/** Who gets a model answer in a finding's thread, and how many an hour.
 * Real app.db and webhook payloads, no mocks. */
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { getJob, listJobs } from "../store/jobs.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { insertFinding, setFindingPosted } from "../store/findings.ts";
import { findReplyRequest, setReplyStatus } from "../store/replies.ts";
import { dispatchGithubEvent } from "./webhook.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { test } from "node:test";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const HOUR_MS = 60 * 60 * 1000;
const REPO = "acme/widgets";

async function withRepo(fn: () => void): Promise<void> {
  const originalDb = getEnv("CM_APP_DB");
  const originalConfig = getEnv("CM_CONFIG_PATH");
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  setEnv("CM_CONFIG_PATH", `${tempDirSync()}/config.json`);
  try {
    await openAppDb();
    activateRepo(REPO, 1);
    markKnowledgeBuilt(REPO, "abc123");
    fn();
  } finally {
    await closeAppDb();
    if (originalDb === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", originalDb);
    if (originalConfig === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", originalConfig);
  }
}

function setPolicy(value: unknown): void {
  updateRepoSettings(REPO, { review_policy_json: JSON.stringify(value) });
}

/** One posted finding on a pull request, the root of the thread replied in. */
function finding(pr: number): string {
  const commentId = `finding-comment-${pr}`;
  insertReview({
    id: `review-${pr}`,
    repo: REPO,
    prNumber: pr,
    jobId: `job-${pr}`,
    headSha: "head",
    baseSha: "base",
    scope: "whole-pr",
    model: "fake",
  });
  setReviewStatus(`review-${pr}`, "posted");
  insertFinding({
    id: `finding-${pr}`,
    reviewId: `review-${pr}`,
    severity: "P1",
    path: "src/app.ts",
    lineFrom: 4,
    lineTo: 4,
    title: "Bad branch",
    bodyMd: "The branch is wrong.",
  });
  setFindingPosted(`finding-${pr}`, commentId);
  return commentId;
}

type Who = {
  pr?: number;
  login?: string;
  author?: string;
  parent?: string;
  body?: string;
};

function reply(
  association: string,
  id: number,
  {
    pr = 7,
    login = "octocat",
    author = "pr-author",
    parent = `finding-comment-${pr}`,
    body = "Why is this a problem?",
  }: Who = {},
) {
  return dispatchGithubEvent(
    "pull_request_review_comment",
    {
      action: "created",
      comment: {
        id,
        in_reply_to_id: parent,
        body,
        path: "src/app.ts",
        line: 4,
        commit_id: "head",
        author_association: association,
        user: { login, type: "User" },
      },
      pull_request: {
        number: pr,
        user: { login: author, type: "User" },
        head: { sha: "head" },
      },
      repository: { full_name: REPO },
    },
    `reply-${id}`,
  );
}

function mention(association: string, id: number, { pr = 7 } = {}) {
  return dispatchGithubEvent(
    "issue_comment",
    {
      action: "created",
      comment: {
        id,
        body: "@co-maintainer why is this a problem?",
        author_association: association,
        user: { login: "octocat", type: "User" },
      },
      issue: { number: pr, pull_request: { url: "pr" } },
      repository: { full_name: REPO },
    },
    `mention-${id}`,
  );
}

type Result = ReturnType<typeof dispatchGithubEvent>;

function expectAnswered(result: Result): void {
  if (result.outcome !== "enqueued" || !result.jobId) {
    throw new Error(`expected an answer: ${JSON.stringify(result)}`);
  }
  if (getJob(result.jobId)?.type !== "reply") {
    throw new Error(`expected a reply job: ${JSON.stringify(result)}`);
  }
}

function expectRefused(result: Result, reason: string): void {
  if (result.outcome !== "skipped" || result.reason !== reason) {
    throw new Error(`expected ${reason}: ${JSON.stringify(result)}`);
  }
}

function expectJobs(count: number): void {
  const jobs = listJobs({});
  if (jobs.length !== count) {
    throw new Error(`expected ${count} jobs, got ${jobs.length}`);
  }
}

test("a thread reply by a stranger is not answered", async () => {
  await withRepo(() => {
    finding(7);
    expectRefused(reply("NONE", 1), "not-a-requester");
    expectRefused(reply("CONTRIBUTOR", 2), "not-a-requester");
    expectJobs(0);
  });
});

test("a stranger's reply to the bot's earlier reply is not answered", async () => {
  await withRepo(() => {
    finding(7);
    expectAnswered(reply("MEMBER", 1));
    const request = findReplyRequest(REPO, "review_comment", "1");
    if (!request) throw new Error("the first reply was not stored");
    setReplyStatus(request.id, "posted", { posted_comment_id: "bot-reply" });

    const parent = "bot-reply";
    expectRefused(reply("NONE", 2, { parent }), "not-a-requester");
    expectRefused(reply("CONTRIBUTOR", 3, { parent }), "not-a-requester");
    expectJobs(1);
    expectAnswered(reply("MEMBER", 4, { parent }));
  });
});

test("requesters, the pull request author and dismissers are answered", async () => {
  await withRepo(() => {
    finding(7);
    expectRefused(reply("CONTRIBUTOR", 1), "not-a-requester");
    expectAnswered(reply("COLLABORATOR", 2));
    expectAnswered(reply("NONE", 3, { login: "newbie", author: "newbie" }));
    setPolicy({ skippers: ["CONTRIBUTOR"] });
    expectAnswered(reply("CONTRIBUTOR", 4));
    setPolicy({ requesters: ["FIRST_TIME_CONTRIBUTOR"] });
    expectAnswered(reply("FIRST_TIME_CONTRIBUTOR", 5));
    // The owner may always dismiss, so is answered whatever requesters says.
    expectAnswered(reply("OWNER", 6));
  });
});

test("one person gets 5 thread answers on a pull request in an hour, owners too", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  await withRepo(() => {
    finding(7);
    finding(8);
    for (let id = 1; id <= 5; id++) expectAnswered(reply("OWNER", id));
    expectRefused(reply("OWNER", 6), "mention-limit");
    expectJobs(5);
    expectAnswered(reply("MEMBER", 7, { login: "hubot" }));
    expectAnswered(reply("OWNER", 8, { pr: 8 }));
    t.mock.timers.tick(HOUR_MS);
    expectAnswered(reply("OWNER", 9));
  });
});

test("a repository gets 30 thread answers in an hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  await withRepo(() => {
    for (let pr = 1; pr <= 32; pr++) finding(pr);
    // A refused reply does not use up the limit.
    expectRefused(reply("NONE", 100, { pr: 1 }), "not-a-requester");
    for (let pr = 1; pr <= 30; pr++) {
      expectAnswered(reply("MEMBER", pr, { pr }));
    }
    expectRefused(reply("MEMBER", 31, { pr: 31 }), "mention-limit");
    expectJobs(30);
    t.mock.timers.tick(HOUR_MS);
    expectAnswered(reply("MEMBER", 32, { pr: 32 }));
  });
});

test("mentions and thread replies use up one limit together", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  await withRepo(() => {
    finding(7);
    for (let id = 1; id <= 3; id++) expectAnswered(mention("MEMBER", id));
    expectAnswered(reply("MEMBER", 4));
    expectAnswered(reply("MEMBER", 5));
    expectRefused(mention("MEMBER", 6), "mention-limit");
    expectRefused(reply("MEMBER", 7), "mention-limit");
    expectJobs(5);
  });
});

test("the repository limit counts mentions and thread replies together", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  await withRepo(() => {
    setPolicy({ mentionLimitPerRepo: 2 });
    finding(7);
    finding(8);
    expectAnswered(mention("MEMBER", 1));
    expectAnswered(reply("MEMBER", 2));
    expectRefused(mention("MEMBER", 3, { pr: 8 }), "mention-limit");
    expectRefused(reply("MEMBER", 4, { pr: 8 }), "mention-limit");
  });
});

test("thread replies honour raised limits, and a redelivery queues nothing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  await withRepo(() => {
    setPolicy({ mentionLimitPerPersonPerPr: 7, mentionLimitPerRepo: 40 });
    for (let pr = 1; pr <= 35; pr++) finding(pr);
    for (let id = 1; id <= 7; id++) {
      expectAnswered(reply("MEMBER", id, { pr: 1 }));
    }
    expectRefused(reply("MEMBER", 8, { pr: 1 }), "mention-limit");
    for (let pr = 2; pr <= 34; pr++) {
      expectAnswered(reply("MEMBER", 100 + pr, { pr }));
    }
    const again = reply("MEMBER", 1, { pr: 1 });
    if (again.outcome !== "skipped") throw new Error(JSON.stringify(again));
    expectJobs(40);
    expectRefused(reply("MEMBER", 200, { pr: 35 }), "mention-limit");
  });
});

test("dismiss still works when the hourly limit is used up", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  await withRepo(() => {
    setPolicy({ mentionLimitPerRepo: 1 });
    finding(7);
    expectAnswered(reply("OWNER", 1));
    expectRefused(reply("OWNER", 2), "mention-limit");
    const dismissed = reply("OWNER", 3, {
      body: "/co-maintainer dismiss false positive",
    });
    if (dismissed.outcome !== "enqueued" || !dismissed.jobId) {
      throw new Error(`dismiss was held: ${JSON.stringify(dismissed)}`);
    }
    const job = getJob(dismissed.jobId);
    if (job?.type !== "skip" || JSON.parse(job.args).command !== "dismiss") {
      throw new Error(`not a dismiss job: ${JSON.stringify(job)}`);
    }
  });
});
