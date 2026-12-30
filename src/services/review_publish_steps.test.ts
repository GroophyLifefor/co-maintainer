/** Posting a pull request review, end to end: the GitHub calls in order, the
 * review payloads, the log lines, the errors and the stored rows of each way
 * it can go. The expected exchange is in fixtures/publish_exchange.json. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FakeAiProvider } from "../ai/fake.ts";
import { reposDir, writeUserConfig } from "../config.ts";
import { GitHubHttpError } from "../github/client.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { listFindingsForReview } from "../store/findings.ts";
import { insertJob, setJobStatus } from "../store/jobs.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import type { JobRow } from "../store/rows.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import {
  getEnv,
  mkdirPath,
  readTextFile,
  writeTextFile,
} from "../testing/runtime.ts";
import type { GitHubClient, Json } from "../types.ts";
import { runReviewJob } from "./review.ts";

const REPO = "acme/widgets";
const FILE = "src/app.ts";
const FIXTURE = new URL("./fixtures/publish_exchange.json", import.meta.url);

// punctuation: code, a fixture line of source code in the reviewed patch
const source = (n: number) => `export const value${n} = ${n};`;
const PATCH = `@@ -0,0 +1,40 @@\n${Array.from(
  { length: 40 },
  (_, i) => `+${source(i + 1)}`,
).join("\n")}`;

const finding = (severity: string, line: number, text = "wrong") => ({
  severity,
  blocking: severity === "P0" || severity === "P1",
  path: FILE,
  lineFrom: line,
  lineTo: line,
  title: `Line ${line} is ${text}`,
  body: `Line ${line} returns the ${text} value.`,
});

interface Plan {
  /** What each review POST of the round fails with, in order. */
  refuse?: number[];
  /** The head has moved by the time the review is posted. */
  moved?: boolean;
  /** The comment list cannot be read once the review is posted. */
  noList?: boolean;
  /** The model the job is pinned to, which the review body names. */
  model?: string;
  /** The reviewEvent setting is `comment` from this round on. */
  commentMode?: boolean;
}

class FakeGithub implements GitHubClient {
  calls: unknown[] = [];
  comments: Json[] = [];
  plan: Plan = {};
  answered = false;
  private posts = 0;
  private listedAfterPost = false;

  round(plan: Plan): void {
    this.plan = plan;
    this.calls = [];
    this.answered = false;
    this.listedAfterPost = false;
    this.posts = 0;
  }

  request<T>(endpoint: string): Promise<T> {
    this.calls.push(`GET ${endpoint}`);
    if (endpoint.includes("/compare/")) {
      return Promise.resolve({
        files: [{ filename: FILE, patch: PATCH }],
      } as T);
    }
    if (endpoint.endsWith("/pulls/1")) {
      const sha = this.plan.moved && this.answered ? "head2" : "head1";
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha, repo: { full_name: REPO } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    return Promise.resolve({ permission: "read", role_name: "read" } as T);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    this.calls.push(`LIST ${endpoint}`);
    if (endpoint.includes("/files")) {
      return Promise.resolve([{ filename: FILE, patch: PATCH }] as T[]);
    }
    if (endpoint.endsWith("/pulls/1/comments")) {
      if (this.plan.noList && this.listedAfterPost) {
        return Promise.reject(new Error("GitHub is unavailable"));
      }
      return Promise.resolve([...this.comments] as T[]);
    }
    return Promise.resolve([] as T[]);
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    this.calls.push({ POST: endpoint, body });
    if (!endpoint.endsWith("/pulls/1/reviews")) {
      return Promise.resolve({ id: 1 } as T);
    }
    const status = this.plan.refuse?.[this.posts];
    this.posts += 1;
    if (status) {
      return Promise.reject(new GitHubHttpError(status, `refused ${status}`));
    }
    this.listedAfterPost = true;
    for (const comment of (body as { comments: Json[] }).comments) {
      this.comments.push({ ...comment, id: 500 + this.comments.length });
    }
    return Promise.resolve({ id: 1000 } as T);
  }

  createCheckRun<T>(endpoint: string): Promise<T> {
    this.calls.push(`CHECK ${endpoint}`);
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    this.calls.push({ PATCH: endpoint, body });
    return Promise.resolve({ id: 9001 } as T);
  }
}

async function round(
  github: FakeGithub,
  id: string,
  findings: unknown[],
  plan: Plan = {},
) {
  const args = {
    trigger: id === "job-1" ? "opened" : "manual",
    ...(plan.model ? { model: plan.model } : {}),
  };
  insertJob({ id, type: "review", repo: REPO, prNumber: 1, args });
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
  if (plan.commentMode) await writeUserConfig({ reviewEvent: "comment" });
  github.round(plan);
  const logs: string[] = [];
  const model = new FakeAiProvider(JSON.stringify({ findings }));
  let thrown: string | undefined;
  try {
    await runReviewJob(
      job,
      (level, message) => logs.push(`${level} ${message}`),
      github,
      {
        async complete(request) {
          const response = await model.complete(request);
          github.answered = true;
          return response;
        },
      },
    );
  } catch (error) {
    thrown = String(error);
  }
  setJobStatus(id, "done");
  const review = getReviewByJobId(id)!;
  return {
    calls: github.calls,
    logs,
    thrown: thrown ?? null,
    review: {
      status: review.status,
      posted: review.posted_review_id,
      findings: review.findings_count,
      missing: review.missing_files,
    },
    rows: listFindingsForReview(review.id).map((row) => ({
      line: row.line_from,
      state: row.state,
      posted: row.posted_comment_id,
      thread: row.thread_comment_id,
    })),
  };
}

/** Runs `rounds` of one pull request in a fresh home with no network. */
async function exchange(rounds: [unknown[], Plan?][]): Promise<unknown[]> {
  const seen: unknown[] = [];
  await withIsolatedHome(async (root) => {
    const offline = offlineEnv(root);
    try {
      await openAppDb();
      await mkdirPath(`${reposDir()}/${REPO}`, { recursive: true });
      await writeTextFile(
        `${reposDir()}/${REPO}/PR_REVIEW_GUIDE.md`,
        "# Guide\nKeep helpers honest.\n",
      );
      activateRepo(REPO, 7);
      markKnowledgeBuilt(REPO, "head1");
      const github = new FakeGithub();
      for (const [index, [findings, plan]] of rounds.entries()) {
        seen.push(await round(github, `job-${index + 1}`, findings, plan));
      }
    } finally {
      try {
        await closeAppDb();
      } finally {
        offline.restore();
      }
    }
  });
  return seen;
}

/** Without what changes from run to run (times, the version), and with the
 * semicolon of the pinned model spelled out for the punctuation check. */
function stable(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
      .replace(/(Duration: |in )\d+(\.\d+)? ?(ms|s)\b/g, "$1<duration>")
      .replace(/\b\d+\.\d+\.\d+\b/g, "<version>")
      .replaceAll("\u003b", "<semicolon>"),
  ) as unknown;
}

const FIRST = [finding("P1", 10), finding("P2", 20), finding("P3", 25)];
const SECOND = [
  finding("P1", 10),
  finding("P2", 20, "stale"),
  finding("P0", 30),
];

const SCENARIOS: Record<string, [unknown[], Plan?][]> = {
  "a second round with a repeated, a changed, a new and a still open finding": [
    [FIRST],
    [SECOND],
  ],
  "comment mode posts a second round as a comment": [
    [FIRST, { commentMode: true }],
    [SECOND, { commentMode: true }],
  ],
  "a held approval answered 422 is posted again": [
    [[finding("P3", 10)], { moved: true, refuse: [422] }],
  ],
  "a second 422": [[[finding("P1", 10)], { refuse: [422, 422] }]],
  "the repost is refused access": [
    [[finding("P1", 10)], { refuse: [422, 403] }],
  ],
  "the post is refused access": [[[finding("P1", 10)], { refuse: [403] }]],
  "the post is answered 429": [[[finding("P1", 10)], { refuse: [429] }]],
  "the post fails on the server": [[[finding("P1", 10)], { refuse: [500] }]],
  "the comment ids cannot be read": [[[finding("P1", 10)], { noList: true }]],
  "a body with forbidden characters is not posted": [
    // \u003b is the semicolon, the character the review body may not have.
    [[finding("P1", 10)], { model: "vendor/a\u003bb" }],
  ],
};

for (const [name, rounds] of Object.entries(SCENARIOS)) {
  test(`publish: ${name}`, async () => {
    const actual = stable(await exchange(rounds));
    let all: Record<string, unknown> = {};
    try {
      all = JSON.parse(
        await readTextFile(fileURLToPath(FIXTURE)),
      ) as typeof all;
    } catch (error) {
      if (!getEnv("UPDATE_FIXTURES")) throw error;
    }
    if (getEnv("UPDATE_FIXTURES")) {
      all[name] = actual;
      await writeTextFile(
        fileURLToPath(FIXTURE),
        `${JSON.stringify(all, null, 2)}\n`,
      );
    }
    assert.deepEqual(actual, all[name]);
    // As text too, so the order of the fields sent to GitHub is held.
    assert.equal(JSON.stringify(actual), JSON.stringify(all[name]));
  });
}
