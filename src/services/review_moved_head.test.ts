import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getJob, insertJob } from "../store/jobs.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import { runReviewJob } from "./review.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
} from "../types.ts";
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
import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateTestFile } from "../testing/locations.ts";

// These tests resolve the config or cache directory. Keep both in a temp
// home of this file's own, never the developer's real ones.
isolateTestFile();

const CLEAN_ANSWER = JSON.stringify({ findings: [] });

const BLOCKING_ANSWER = JSON.stringify({
  findings: [
    {
      severity: "P0",
      blocking: true,
      path: "src/app.ts",
      lineFrom: 4,
      lineTo: 4,
      symbol: "helper()",
      title: "The helper deletes every row",
      body: "The helper deletes every row, so stored data is lost.\n\nThe delete has no condition.\n\nIf you'd like me to explain it in more detail, please ask.",
    },
  ],
});

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const original = names.map((name) => getEnv(name));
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
      const value = original[index];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    });
  }
}

/** What happens to the pull request while the model is writing its answer. */
type During = "nothing" | "push" | "unreadable";

class FakeGithub implements GitHubClient {
  head = "head1";
  unreadable = false;
  answered = false;
  /** Reads of the pull request itself made after the model answered. */
  lateHeadReads = 0;
  reviews: Json[] = [];
  checkCreates: Json[] = [];
  checkUpdates: Json[] = [];
  private writes = 0;

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.endsWith("/pulls/1")) {
      if (this.answered) this.lateHeadReads += 1;
      if (this.unreadable) {
        return Promise.reject(new Error("GitHub is unavailable"));
      }
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: "acme/widgets" } },
        base: {
          sha: "base1",
          ref: "main",
          repo: { full_name: "acme/widgets" },
        },
      } as T);
    }
    return Promise.reject(new Error(`unexpected request ${endpoint}`));
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint.includes("/files")) {
      return Promise.resolve([
        { filename: "src/app.ts", patch: "@@ -4 +4 @@\n-a\n+b" },
      ] as T[]);
    }
    return Promise.resolve([] as T[]);
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    if (endpoint.endsWith("/pulls/1/reviews")) this.reviews.push(body as Json);
    this.writes += 1;
    return Promise.resolve({ id: 1000 + this.writes } as T);
  }

  createCheckRun<T>(_endpoint: string, body: unknown): Promise<T> {
    this.checkCreates.push(body as Json);
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(_endpoint: string, body: unknown): Promise<T> {
    this.checkUpdates.push(body as Json);
    return Promise.resolve({ id: 9001 } as T);
  }
}

async function review(answer: string, during: During) {
  const github = new FakeGithub();
  const model = new FakeAiProvider(answer);
  const ai: AiProvider = {
    async complete(request: AiRequest): Promise<AiResponse> {
      const response = await model.complete(request);
      github.answered = true;
      if (during === "push") github.head = "head2";
      if (during === "unreadable") github.unreadable = true;
      return response;
    },
  };
  activateRepo("acme/widgets", 7);
  markKnowledgeBuilt("acme/widgets", "head1");
  insertJob({
    id: "job-rev",
    type: "review",
    repo: "acme/widgets",
    prNumber: 1,
    args: { trigger: "opened" },
  });
  await runReviewJob(getJob("job-rev")!, () => {}, github, ai);

  assert.equal(github.reviews.length, 1, "exactly one review is posted");
  assert.equal(github.checkCreates.length, 1, "exactly one check run");
  assert.equal(github.checkCreates[0]!.head_sha, "head1");
  const completed = github.checkUpdates.filter(
    (body) => body.status === "completed",
  );
  assert.ok(completed.length > 0, "the check run was completed");
  return {
    posted: github.reviews[0]!,
    conclusion: completed.at(-1)!.conclusion,
    lateHeadReads: github.lateHeadReads,
  };
}

test("a commit pushed during the review turns the approval into a comment on the reviewed commit", async () => {
  await withEnv(async () => {
    const result = await review(CLEAN_ANSWER, "push");
    assert.equal(result.posted.event, "COMMENT");
    assert.equal(result.posted.commit_id, "head1");
    assert.match(String(result.posted.body), /newer commit/i);
    assert.equal(result.conclusion, "neutral");
  });
});

test("an unchanged head is approved", async () => {
  await withEnv(async () => {
    const result = await review(CLEAN_ANSWER, "nothing");
    assert.equal(result.posted.event, "APPROVE");
    assert.equal(result.posted.commit_id, "head1");
    assert.doesNotMatch(String(result.posted.body), /newer commit/i);
    assert.equal(result.conclusion, "success");
  });
});

test("a head that cannot be read again is not approved", async () => {
  await withEnv(async () => {
    const result = await review(CLEAN_ANSWER, "unreadable");
    assert.equal(result.posted.event, "COMMENT");
    assert.equal(result.posted.commit_id, "head1");
    assert.equal(result.conclusion, "neutral");
  });
});

test("a blocking review still requests changes and does not read the head again", async () => {
  let approving = 0;
  await withEnv(async () => {
    approving = (await review(CLEAN_ANSWER, "nothing")).lateHeadReads;
  });
  await withEnv(async () => {
    const result = await review(BLOCKING_ANSWER, "push");
    assert.equal(result.posted.event, "REQUEST_CHANGES");
    assert.equal(result.posted.commit_id, "head1");
    assert.doesNotMatch(String(result.posted.body), /newer commit/i);
    // The approval costs one read of the pull request that this does not.
    assert.equal(result.lateHeadReads, approving - 1);
  });
});
