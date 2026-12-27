/** On a repository that reviews incrementally, the round after the review
 * guide was rebuilt still reads only what changed. The rebuild goes on the
 * pull request's record and keeps the approval back, and a file an earlier
 * round never read is sent again rather than dropping out of the coverage. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { claimJob, insertJob } from "../store/jobs.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { runReviewJob } from "./review.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
} from "../types.ts";
import type { JobRow } from "../store/rows.ts";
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

/** The trigger an imported round is stored with. */
const IMPORT_TRIGGER = "import-state";
const REPO = "acme/widgets";
const LOG_LINE =
  "info the review guide was rebuilt, reviewing what changed and keeping the approval back";

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/${REPO}`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/${REPO}/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  try {
    await openAppDb();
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

const A = file("src/a.ts", "markerAlpha()");
const B = file("src/b.ts", "markerBravo()");
const C = file("src/c.ts", "markerCharlie()");

/** GitHub sends no patch for this one. */
const B_WITHHELD: Json = {
  filename: "src/b.ts",
  status: "modified",
  additions: 9000,
  deletions: 0,
  changes: 9000,
};

class FakeGithub implements GitHubClient {
  writes: { endpoint: string; body: Json }[] = [];
  checkUpdates: Json[] = [];
  requested: string[] = [];
  head: string;
  files: Json[];
  compared: Json[];

  constructor(head: string, files: Json[], compared: Json[] = []) {
    this.head = head;
    this.files = files;
    this.compared = compared;
  }

  request<T>(endpoint: string): Promise<T> {
    this.requested.push(endpoint);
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
    if (endpoint.startsWith(`repos/${REPO}/compare/`)) {
      return Promise.resolve({ files: this.compared } as T);
    }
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

  event(): string {
    const posted = this.writes.filter((write) =>
      write.endpoint.endsWith("/pulls/1/reviews"),
    );
    assert.equal(posted.length, 1, JSON.stringify(this.writes));
    return String(posted[0]!.body.event);
  }

  conclusion(): string {
    const done = this.checkUpdates.filter(
      (item) => item.status === "completed",
    );
    const last = done.at(-1);
    assert.ok(last, "the check run was never completed");
    return String(last.conclusion);
  }
}

class RecordingAi implements AiProvider {
  requests: AiRequest[] = [];
  private answer: string;

  constructor(answer = '{"findings":[]}') {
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

function job(id: string, trigger: string): JobRow {
  insertJob({
    id,
    type: "review",
    repo: REPO,
    prNumber: 1,
    args: { trigger },
  });
  // Claimed, so the next round can be queued for the same pull request.
  claimJob(id);
  return {
    id,
    type: "review",
    repo: REPO,
    pr_number: 1,
    status: "running",
    args: JSON.stringify({ trigger }),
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
}

function repository(scope: "incremental" | "whole-pr"): void {
  activateRepo(REPO, 7);
  updateRepoSettings(REPO, { review_scope: scope });
  markKnowledgeBuilt(REPO, "base1");
}

type Round = {
  github: FakeGithub;
  ai: RecordingAi;
  logs: string[];
  id: string;
};

async function review(
  id: string,
  trigger: string,
  github: FakeGithub,
  ai = new RecordingAi(),
): Promise<Round> {
  const logs: string[] = [];
  await runReviewJob(
    job(id, trigger),
    (level, message) => logs.push(`${level} ${message}`),
    github,
    ai,
  );
  return { github, ai, logs, id };
}

/** Builds the guide again, with a later stamp than the one before. */
async function rebuildGuide(): Promise<void> {
  await new Promise((done) => setTimeout(done, 20));
  markKnowledgeBuilt(REPO, "base1");
}

const firstRound = (files: Json[], ai?: RecordingAi) =>
  review("job-1", "opened", new FakeGithub("head1", files), ai);

/** The push after round 1 changed `compared`, and the pull request now holds
 * `files`. */
const secondRound = (files: Json[], compared: Json[]) =>
  review("job-2", "synchronize", new FakeGithub("head2", files, compared));

function assertWholePr(round: Round): void {
  const row = getReviewByJobId(round.id)!;
  assert.equal(row.scope, "whole-pr");
  assert.equal(row.base_sha, "base1");
  assert.deepEqual(
    round.github.requested.filter((path) => path.includes("/compare/")),
    [],
    "a whole-pr round reads no compare",
  );
}

function assertIncremental(round: Round): void {
  const row = getReviewByJobId(round.id)!;
  assert.equal(row.scope, "incremental");
  assert.equal(row.base_sha, "head1");
}

/** How many files the stored round says it did not read. */
function missingFiles(id: string): unknown {
  return { ...getReviewByJobId(id)! }["missing_files" as never];
}

function logged(round: Round): number {
  return round.logs.filter((line) => line === LOG_LINE).length;
}

test("after a rebuilt guide the next round stays incremental, sends the file never read again and does not approve", async () => {
  await withEnv(async () => {
    repository("incremental");
    const first = await firstRound([A, B_WITHHELD]);
    assert.equal(first.github.event(), "COMMENT");

    await rebuildGuide();
    const second = await secondRound([A, B_WITHHELD, C], [C]);

    assertIncremental(second);
    assert.ok(!second.ai.sent().includes("markerAlpha"), "a.ts was resent");
    assert.match(second.ai.sent(), /src\/b\.ts/);
    assert.match(second.ai.sent(), /markerCharlie/);
    assert.equal(missingFiles("job-2"), 1);
    assert.notEqual(second.github.event(), "APPROVE");
    assert.equal(second.github.conclusion(), "neutral");
    assert.equal(logged(second), 1, second.logs.join("\n"));
  });
});

test("after a rebuilt guide a fully read change is not approved, and a blocking finding still requests changes", async () => {
  await withEnv(async () => {
    repository("incremental");
    const title = "Alpha helper drops the retry";
    const found = JSON.stringify({
      findings: [
        {
          severity: "P0",
          blocking: true,
          path: "src/a.ts",
          lineFrom: 4,
          lineTo: 4,
          symbol: "markerAlpha()",
          title,
          body: "The retry is gone.",
        },
      ],
    });
    const first = await firstRound([A, B], new RecordingAi(found));
    assert.equal(first.github.event(), "REQUEST_CHANGES");

    await rebuildGuide();
    const second = await secondRound([A, B, C], [C]);

    assertIncremental(second);
    assert.ok(second.ai.sent().includes("markerCharlie"), "c.ts was not sent");
    assert.ok(!second.ai.sent().includes("markerBravo"), "b.ts was resent");
    // The finding on the file nobody changed is carried and still blocks.
    assert.equal(second.github.event(), "REQUEST_CHANGES");
    assert.equal(second.github.conclusion(), "neutral");
    assert.equal(logged(second), 1, second.logs.join("\n"));
  });
});

test("with the guide not rebuilt the round stays incremental", async () => {
  await withEnv(async () => {
    repository("incremental");
    await firstRound([A, B_WITHHELD]);
    const second = await secondRound([A, B_WITHHELD, C], [C]);

    assertIncremental(second);
    assert.ok(!second.ai.sent().includes("markerAlpha"), "a.ts was resent");
    assert.match(second.ai.sent(), /markerCharlie/);
    assert.equal(missingFiles("job-2"), 1);
    assert.equal(logged(second), 0);
  });
});

test("after an imported round a rebuilt guide leaves the round incremental", async () => {
  await withEnv(async () => {
    repository("incremental");
    await firstRound([A, B]);
    getAppDb()
      .prepare(`UPDATE reviews SET "trigger" = ? WHERE job_id = ?`)
      .run(IMPORT_TRIGGER, "job-1");

    await rebuildGuide();
    const second = await secondRound([A, B, C], [C]);

    assertIncremental(second);
    assert.equal(logged(second), 0);
  });
});

test("a first round says nothing about a rebuilt guide", async () => {
  await withEnv(async () => {
    repository("incremental");
    await rebuildGuide();
    const first = await firstRound([A, B]);

    assertWholePr(first);
    assert.equal(logged(first), 0);
  });
});

test("a whole-pr repository says nothing about a rebuilt guide", async () => {
  await withEnv(async () => {
    repository("whole-pr");
    await firstRound([A, B]);
    await rebuildGuide();
    const second = await secondRound([A, B, C], [C]);

    assertWholePr(second);
    assert.equal(logged(second), 0);
  });
});
