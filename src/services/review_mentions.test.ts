/** An `@` in text the model wrote must not reach GitHub as a mention, whether
 * it goes out as the review summary, an inline comment or a reply. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAiProvider } from "../ai/fake.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { insertJob, getJob } from "../store/jobs.ts";
import { createReplyRequestAndJob } from "../store/replies.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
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
import type { JobRow } from "../store/rows.ts";
import { runReplyJob } from "./replies.ts";
import { runReviewJob } from "./review.ts";

isolateTestFile();

/** The zero-width space that goes right after a model-written `@`. */
const Z = "\u200b";

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const keys = [
    "CM_APP_DB",
    "CM_REPOS_DIR",
    "CM_CONFIG_PATH",
    // The cache directory, on Linux, Windows and macOS.
    "XDG_CACHE_HOME",
    "LOCALAPPDATA",
    "HOME",
    "USERPROFILE",
  ];
  const original = keys.map((key) => getEnv(key));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  for (const key of keys.slice(3)) setEnv(key, `${dir}/cache`);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  try {
    await openAppDb();
    activateRepo("acme/widgets", 7);
    markKnowledgeBuilt("acme/widgets", "head1");
    await fn();
  } finally {
    await closeAppDb();
    offline.restore();
    await removePath(dir, { recursive: true });
    keys.forEach((key, index) => {
      const value = original[index];
      if (value === undefined) deleteEnv(key);
      else setEnv(key, value);
    });
  }
}

class FakeGithub implements GitHubClient {
  writes: { endpoint: string; body: unknown }[] = [];

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.includes("/compare/")) {
      return Promise.resolve({ files: [] } as T);
    }
    if (endpoint.includes("/pulls/1") && !endpoint.includes("/files")) {
      return Promise.resolve({
        number: 1,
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
      return Promise.resolve([
        { filename: "src/app.ts", patch: "@@ -4 +4 @@" },
      ] as T[]);
    }
    if (endpoint.includes("/pulls/1/comments")) {
      return Promise.resolve([
        {
          id: 10,
          body: "The original finding.",
          path: "src/app.ts",
          line: 4,
          user: { login: "co-maintainer[bot]", type: "Bot" },
        },
      ] as T[]);
    }
    return Promise.resolve([] as T[]);
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    this.writes.push({ endpoint, body });
    return Promise.resolve({ id: 900 + this.writes.length } as T);
  }
}

/** Runs one reply job whose model answer is `answer` and returns the text of
 * the comment posted on GitHub, without its hidden marker line. */
async function postedReply(
  answer: string,
  sourceKind: "review_comment" | "issue_comment" = "review_comment",
): Promise<string> {
  let posted = "";
  await withEnv(async () => {
    const created = createReplyRequestAndJob({
      repo: "acme/widgets",
      prNumber: 1,
      sourceKind,
      sourceCommentId: "101",
      targetCommentId: sourceKind === "review_comment" ? "10" : undefined,
      sourceBody: "Can you explain this?",
      sourceAuthor: "octocat",
    });
    const github = new FakeGithub();
    await runReplyJob(
      getJob(created.request.job_id!)!,
      () => {},
      github,
      new FakeAiProvider(answer),
    );
    assert.equal(github.writes.length, 1);
    const body = String((github.writes[0]!.body as Json).body);
    posted = body.slice(body.indexOf("\n") + 1);
  });
  return posted;
}

type PostedReview = { body: string; comments: { body: string }[] };

/** Runs one review whose single finding has this title and body, and returns
 * the review posted on GitHub. */
async function postedReview(
  title: string,
  body: string,
): Promise<PostedReview> {
  let posted: PostedReview | undefined;
  await withEnv(async () => {
    insertJob({
      id: "job-rev",
      type: "review",
      repo: "acme/widgets",
      prNumber: 1,
      args: { trigger: "opened" },
    });
    const job: JobRow = {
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
    const github = new FakeGithub();
    const answer = JSON.stringify({
      findings: [
        {
          severity: "P2",
          blocking: false,
          path: "src/app.ts",
          lineFrom: 4,
          lineTo: 4,
          symbol: "helper()",
          title,
          body,
        },
      ],
    });
    await runReviewJob(job, () => {}, github, new FakeAiProvider(answer));
    const write = github.writes.find((item) =>
      item.endpoint.endsWith("/pulls/1/reviews"),
    );
    assert.ok(write, "no review was posted");
    posted = write.body as PostedReview;
  });
  return posted!;
}

test("a reply's mentions are posted with a zero-width space after the @", async () => {
  for (const kind of ["review_comment", "issue_comment"] as const) {
    assert.equal(
      await postedReply("ask @acme/security and @bob", kind),
      `ask @${Z}acme/security and @${Z}bob`,
    );
  }
});

test("an @ before a digit or a hyphen, or after punctuation, is broken too", async () => {
  assert.equal(
    await postedReply(
      "@bob (@carol) see @1password and @-dash, but not @ alone",
    ),
    `@${Z}bob (@${Z}carol) see @${Z}1password and @${Z}-dash, but not @ alone`,
  );
});

test("a reply keeps an @ inside backticks and fenced blocks as is", async () => {
  const code = "Use `@bob` here:\n\n```ts\n// @bob owns this\n```\n\n";
  assert.equal(
    await postedReply(`${code}Then ask @carol.`),
    `${code}Then ask @${Z}carol.`,
  );
});

test("a reply keeps an e-mail address as is", async () => {
  assert.equal(
    await postedReply("mail me at a@b.com or user1@example.org, cc @bob"),
    `mail me at a@b.com or user1@example.org, cc @${Z}bob`,
  );
});

test("an inline comment breaks mentions and keeps code and e-mail addresses", async () => {
  const code = "Run `@bob` first:\n\n```ts\n// @bob owns this\n```";
  const review = await postedReview(
    "The helper ignores its argument",
    `ask @acme/security and @bob, or mail me at a@b.com\n\n${code}`,
  );
  assert.equal(review.comments.length, 1);
  const comment = review.comments[0]!.body;
  assert.ok(
    comment.includes(
      `ask @${Z}acme/security and @${Z}bob, or mail me at a@b.com`,
    ),
    comment,
  );
  assert.ok(comment.includes(code), comment);
});

test("the review summary breaks the model's mentions and leaves the product's lines alone", async () => {
  const review = await postedReview(
    "The helper ignores its argument",
    "@bob should check the helper.",
  );
  assert.ok(review.comments[0]!.body.includes(`@${Z}bob should check`));
  assert.ok(
    review.body.includes(`@${Z}bob should check the helper.`),
    review.body,
  );
  assert.ok(!review.body.includes("@bob"), review.body);
  const lines = review.body.split("\n");
  for (const line of [
    "Review summary",
    "New (1)",
    "<details>",
    "<summary>Metadata</summary>",
    "- Activity: job-rev",
    "</details>",
  ]) {
    assert.ok(lines.includes(line), `missing ${line} in ${review.body}`);
  }
  // The only zero-width space is the one after the model's @.
  assert.equal(review.body.split(Z).length - 1, 1, review.body);
});
