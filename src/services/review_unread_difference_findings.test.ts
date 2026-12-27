/** A round that could not read the changes since the last one reviews
 * nothing and stores no findings. The findings an earlier round left open
 * stay open and keep blocking: the review and the check of that round name
 * them, the MCP list still returns them, and the startup sweep still sees the
 * pull request as blocked. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { claimJob, insertJob } from "../store/jobs.ts";
import { getReviewByJobId, latestFindingsReview } from "../store/reviews.ts";
import { listFindingsForReview } from "../store/findings.ts";
import { GitHubHttpError } from "../github/client.ts";
import { handleMcpRead } from "../remote/server/mcp.ts";
import { appReviewEvent, runReviewJob } from "./review.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
} from "../types.ts";
import type { JobRow, RemoteTokenRow } from "../store/rows.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const REPO = "acme/widgets";

async function withRepo(
  scope: "incremental" | "whole-pr",
  fn: () => Promise<void>,
): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/${REPO}`, { recursive: true });
  await writeTextFile(
    `${dir}/config.json`,
    JSON.stringify({ coMaintainerMcpAccess: true }),
  );
  await writeTextFile(
    `${dir}/repos/${REPO}/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  try {
    await openAppDb();
    activateRepo(REPO, 7);
    updateRepoSettings(REPO, { review_scope: scope });
    markKnowledgeBuilt(REPO, "base1");
    await fn();
    assert.deepEqual(offline.fetched, [], "the test used the network");
  } finally {
    await closeAppDb();
    offline.restore();
    await removePath(dir, { recursive: true });
    names.forEach((name, index) => {
      const value = originals[index];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    });
  }
}

/** A file whose patch carries `marker`, so a model request shows whether the
 * file was sent. */
function file(filename: string, marker: string): Json {
  return {
    filename,
    status: "modified",
    patch: `@@ -4 +4 @@\n-old\n+${marker}`,
    additions: 1,
    deletions: 1,
    changes: 2,
  };
}

const C = file("src/c.ts", "markerCharlie()");
const D = file("src/d.ts", "markerDelta()");

/** What one comparison of two commits answers: its files, or an error. */
type Compare = Json[] | Error;

class FakeGithub implements GitHubClient {
  writes: { endpoint: string; body: Json }[] = [];
  checkUpdates: Json[] = [];
  head: string;
  files: Json[];
  compares: Record<string, Compare>;

  constructor(
    head: string,
    files: Json[],
    compares: Record<string, Compare> = {},
  ) {
    this.head = head;
    this.files = files;
    this.compares = compares;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint === `repos/${REPO}/pulls/1`) {
      return Promise.resolve({
        number: 1,
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: REPO } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    const range = endpoint.split(`repos/${REPO}/compare/`)[1];
    const compare = range ? this.compares[range] : undefined;
    if (compare instanceof Error) return Promise.reject(compare);
    if (compare) return Promise.resolve({ files: compare } as T);
    return Promise.reject(new Error(`unexpected request ${endpoint}`));
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint === `repos/${REPO}/pulls/1/files`) {
      return Promise.resolve(this.files as T[]);
    }
    return Promise.resolve([]);
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    this.writes.push({ endpoint, body: body as Json });
    return Promise.resolve({ id: 1000 + this.writes.length } as T);
  }

  createCheckRun<T>(): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(_endpoint: string, body: unknown): Promise<T> {
    this.checkUpdates.push(body as Json);
    return Promise.resolve({ id: 9001 } as T);
  }

  reviews(): Json[] {
    return this.writes
      .filter((write) => write.endpoint.endsWith("/pulls/1/reviews"))
      .map((write) => write.body);
  }

  review(): Json {
    const posted = this.reviews();
    assert.equal(posted.length, 1, JSON.stringify(this.writes));
    return posted[0]!;
  }

  event(): string {
    return String(this.review().event);
  }

  body(): string {
    return String(this.review().body);
  }

  conclusion(): string {
    const done = this.checkUpdates.filter(
      (item) => item.status === "completed",
    );
    const last = done.at(-1);
    assert.ok(last, "the check run was never completed");
    return String(last.conclusion);
  }

  /** Everything a person can read of this round on GitHub. */
  said(): string {
    const checks = this.checkUpdates.map((item) => {
      const output = (item.output ?? {}) as Json;
      return `${String(output.title ?? "")}\n${String(output.summary ?? "")}`;
    });
    const bodies = this.writes.map((write) => String(write.body.body ?? ""));
    return [...bodies, ...checks].join("\n");
  }
}

const CLEAN = '{"findings":[]}';
const BLOCKING = JSON.stringify({
  findings: [
    {
      severity: "P0",
      blocking: true,
      path: "src/c.ts",
      lineFrom: 4,
      lineTo: 4,
      symbol: "markerCharlie()",
      title: "Charlie drops the retry",
      body: "The retry is gone.",
    },
  ],
});

class RecordingAi implements AiProvider {
  requests: AiRequest[] = [];
  private answer: string;

  constructor(answer: string) {
    this.answer = answer;
  }

  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(structuredClone(request));
    return Promise.resolve({
      text: this.answer,
      tokensIn: 1,
      tokensOut: 1,
      provider: "openrouter",
      model: "test",
    });
  }

  sent(): string {
    return JSON.stringify(this.requests);
  }
}

type Round = { github: FakeGithub; ai: RecordingAi; id: string };

async function review(
  id: string,
  github: FakeGithub,
  answer = CLEAN,
): Promise<Round> {
  const args = { trigger: id === "job-1" ? "opened" : "synchronize" };
  insertJob({ id, type: "review", repo: REPO, prNumber: 1, args });
  // Claimed, so the next round can be queued for the same pull request.
  claimJob(id);
  const job: JobRow = {
    id,
    type: "review",
    repo: REPO,
    pr_number: 1,
    status: "running",
    args: JSON.stringify(args),
    delivery_id: null,
    queue_key: null,
    attempt: 0,
    created_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
    error: null,
    superseded_by: null,
    cancel_reason: null,
  };
  const ai = new RecordingAi(answer);
  await runReviewJob(job, () => {}, github, ai);
  return { github, ai, id };
}

const TOKEN: RemoteTokenRow = {
  id: "token-1",
  name: "test",
  token_hash: "x",
  active: 1,
  created_at: new Date().toISOString(),
  last_used_at: null,
  mcp_read: 1,
};

async function mcpFindings(): Promise<Json> {
  const url = new URL(
    `http://127.0.0.1/api/remote/mcp/findings?repo=${REPO}&pr=1`,
  );
  const response = await handleMcpRead(new Request(url), url, TOKEN);
  assert.equal(response.status, 200);
  return (await response.json()) as Json;
}

const CHARLIE = /src\/c\.ts[^\n]*markerCharlie/;

const UNREADABLE_DIFFERENCES: [string, Error | Json[]][] = [
  ["the commit is gone", new GitHubHttpError(404, "Not Found")],
  ["GitHub refuses access", new GitHubHttpError(403, "Forbidden")],
  [
    "the answer is at the 300 file limit",
    Array.from({ length: 300 }, (_, index) =>
      file(`notes/n${index}.txt`, `note${index}`),
    ),
  ],
];

for (const [name, answer] of UNREADABLE_DIFFERENCES) {
  test(`${name}: the blocking finding of the round before stays open and blocking`, async () => {
    await withRepo("incremental", async () => {
      const first = await review(
        "job-1",
        new FakeGithub("head1", [C]),
        BLOCKING,
      );
      assert.equal(first.github.event(), "REQUEST_CHANGES");

      const second = await review(
        "job-2",
        new FakeGithub("head2", [C, D], { "head1...head2": answer }),
      );
      // The round posts a comment, which leaves the request for changes in
      // place on GitHub, and says the finding is still open.
      assert.equal(second.github.event(), "COMMENT");
      assert.equal(second.github.conclusion(), "neutral");
      const body = second.github.body();
      assert.match(body, /src\/c\.ts[^\n]*The retry is gone/);
      assert.match(body, /still open/i);
      assert.match(body, /request for changes stands/i);
      const check = second.github.checkUpdates.at(-1)!.output as Json;
      assert.match(String(check.summary), /1 finding from earlier rounds/);
      assert.equal((check.annotations as Json[]).length, 1);

      // The findings that stand are the first round's.
      const standing = latestFindingsReview(REPO, 1);
      assert.equal(standing?.id, getReviewByJobId("job-1")!.id);
      const rows = listFindingsForReview(standing!.id);
      assert.equal(appReviewEvent(rows, "model"), "REQUEST_CHANGES");

      // The MCP list returns the open finding with the round it comes from.
      const listed = await mcpFindings();
      assert.equal((listed.review as Json).headSha, "head1");
      const findings = listed.findings as Json[];
      assert.equal(findings.length, 1);
      assert.match(String(findings[0]!.title), CHARLIE);
    });
  });
}

test("a round that reads the changes again is the one whose findings stand", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [C]), BLOCKING);
    await review(
      "job-2",
      new FakeGithub("head2", [C, D], {
        "head1...head2": new GitHubHttpError(404, "Not Found"),
      }),
    );
    updateRepoSettings(REPO, { review_scope: "whole-pr" });
    const whole = await review("job-3", new FakeGithub("head3", [C, D]));
    assert.equal(
      latestFindingsReview(REPO, 1)?.id,
      getReviewByJobId(whole.id)!.id,
    );
  });
});
