/** GitHub answers 422 to a review POST. The review is posted again as a review
 * with the same event and commit, its comments written into the body, and an
 * issue comment never stands in for it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAiProvider } from "../ai/fake.ts";
import { GitHubHttpError } from "../github/client.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { insertJob } from "../store/jobs.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import type { JobRow } from "../store/rows.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import type { GitHubClient, Json } from "../types.ts";
import { runReviewJob } from "./review.ts";

isolateTestFile();

const FINDINGS = [
  { line: 4, title: "The helper ignores its argument" },
  { line: 14, title: "The total drops the last row" },
  { line: 24, title: "The cache key leaves out the user" },
];

const PATCH = FINDINGS.map(
  (item) => `@@ -${item.line} +${item.line} @@\n-old\n+new`,
).join("\n");

type ReviewPost = {
  event: string;
  commit_id: string;
  body: string;
  comments?: Json[];
};

/** Answers 422 to the first `refused` review POSTs. */
class FakeGithub implements GitHubClient {
  reviewPosts: ReviewPost[] = [];
  issuePosts: unknown[] = [];
  private refused: number;

  constructor(refused: number) {
    this.refused = refused;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.includes("/pulls/1") && !endpoint.includes("/files")) {
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha: "head1", repo: { full_name: "acme/widgets" } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    throw new Error(`unexpected request ${endpoint}`);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint.includes("/files")) {
      return Promise.resolve([{ filename: "src/app.ts", patch: PATCH }] as T[]);
    }
    return Promise.resolve([]);
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    if (endpoint.endsWith("/pulls/1/reviews")) {
      this.reviewPosts.push(body as ReviewPost);
      if (this.reviewPosts.length <= this.refused) {
        return Promise.reject(new GitHubHttpError(422, "Validation Failed"));
      }
    }
    if (endpoint.endsWith("/issues/1/comments")) this.issuePosts.push(body);
    return Promise.resolve({ id: 1000 + this.reviewPosts.length } as T);
  }

  createCheckRun<T>(): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }
}

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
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
      const original = originals[index];
      if (original === undefined) deleteEnv(name);
      else setEnv(name, original);
    });
  }
}

function seed(): JobRow {
  activateRepo("acme/widgets", 7);
  markKnowledgeBuilt("acme/widgets", "head1");
  insertJob({
    id: "job-rev",
    type: "review",
    repo: "acme/widgets",
    prNumber: 1,
    args: { trigger: "opened" },
  });
  return {
    id: "job-rev",
    type: "review",
    repo: "acme/widgets",
    pr_number: 1,
    status: "running",
    args: JSON.stringify({ trigger: "opened" }),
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

/** Reviews a pull request with three findings, blocking or not. */
async function review(blocking: boolean, refused: number) {
  const github = new FakeGithub(refused);
  const ai = new FakeAiProvider(
    JSON.stringify({
      findings: FINDINGS.map((item) => ({
        severity: blocking ? "P1" : "P2",
        blocking,
        path: "src/app.ts",
        lineFrom: item.line,
        lineTo: item.line,
        title: item.title,
        body: `${item.title}.`,
      })),
    }),
  );
  const errors: string[] = [];
  let thrown: unknown;
  try {
    await runReviewJob(
      seed(),
      (level, message) => {
        if (level === "error") errors.push(message);
      },
      github,
      ai,
    );
  } catch (error) {
    thrown = error;
  }
  return { github, errors, thrown, row: getReviewByJobId("job-rev") };
}

function assertPostedAgain(
  run: Awaited<ReturnType<typeof review>>,
  event: string,
): void {
  const { github, row, thrown } = run;
  assert.equal(thrown, undefined);
  assert.equal(github.reviewPosts.length, 2, "expected a second review POST");
  const [first, second] = github.reviewPosts as [ReviewPost, ReviewPost];
  assert.equal(first.event, event);
  assert.equal(first.comments?.length, FINDINGS.length);
  assert.equal(second.event, event);
  assert.equal(second.commit_id, "head1");
  assert.deepEqual(second.comments ?? [], []);

  // What the second body says on top of the first one: the moved comments.
  const before = new Set(first.body.split("\n"));
  const added = second.body
    .split("\n")
    .filter((line) => !before.has(line))
    .join("\n");
  for (const item of FINDINGS) {
    assert.ok(added.includes("src/app.ts"), `no path:\n${second.body}`);
    assert.match(added, new RegExp(`\\b${item.line}\\b`));
    assert.ok(
      added.includes(`${item.title}.`),
      `no "${item.title}":\n${added}`,
    );
  }
  assert.match(added, /\b3\b/, "the body does not say how many were moved");

  assert.equal(github.issuePosts.length, 0, "no issue comment");
  assert.equal(row?.status, "posted");
  assert.equal(row?.posted_review_id, "1002");
}

test("a REQUEST_CHANGES review GitHub refuses is posted again as REQUEST_CHANGES", async () => {
  await withEnv(async () => {
    assertPostedAgain(await review(true, 1), "REQUEST_CHANGES");
  });
});

test("an APPROVE review GitHub refuses is posted again as APPROVE", async () => {
  await withEnv(async () => {
    assertPostedAgain(await review(false, 1), "APPROVE");
  });
});

test("a second 422 fails the review, logs an error and posts no issue comment", async () => {
  await withEnv(async () => {
    const { github, errors, thrown, row } = await review(true, 2);
    assert.equal(github.reviewPosts.length, 2);
    assert.equal(github.issuePosts.length, 0, "no issue comment");
    assert.equal(row?.status, "failed");
    // A thrown error is logged by the job runner.
    assert.ok(errors.length > 0 || thrown !== undefined, "nothing was logged");
  });
});

test("a review GitHub accepts is posted once, with its comments inline", async () => {
  await withEnv(async () => {
    const { github, row } = await review(true, 0);
    assert.equal(github.reviewPosts.length, 1);
    assert.equal(github.reviewPosts[0]?.comments?.length, FINDINGS.length);
    assert.equal(github.issuePosts.length, 0);
    assert.equal(row?.status, "posted");
  });
});
