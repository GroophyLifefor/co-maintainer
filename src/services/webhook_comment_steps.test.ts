/** What an `issue_comment` on a pull request and a
 * `pull_request_review_comment` answer, which statements they run on app.db and
 * in which order, what they write and what they print, in one scenario per
 * branch. Compared with committed files. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  deactivateRepoByGithub,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { setPrReviewsOff } from "../store/subjects.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { insertFinding, setFindingPosted } from "../store/findings.ts";
import { findReplyRequest, setReplyStatus } from "../store/replies.ts";
import { isolateTestFile, setEnvFor } from "../testing/locations.ts";
import { getEnv, mkdirPathSync } from "../testing/runtime.ts";
import { dispatchGithubEvent } from "./webhook.ts";

const home = isolateTestFile();
let databases = 0;

const EXPECTED = new URL(
  "./webhook_comment_steps.expected.json",
  import.meta.url,
);
const REPO = "acme/widgets";

type Comment = {
  body?: string;
  association?: string;
  id?: unknown;
  userType?: string;
  action?: string;
  repo?: string;
  number?: number;
  installation?: Record<string, unknown>;
};

function payload(c: Comment): Record<string, unknown> {
  return {
    action: c.action ?? "created",
    comment: {
      id: "id" in c ? c.id : 100,
      body: c.body ?? "@co-maintainer why?",
      author_association: c.association ?? "OWNER",
      user: { login: "octocat", type: c.userType ?? "User" },
    },
    issue: {
      number: "number" in c ? c.number : 7,
      pull_request: { url: "pr" },
      draft: false,
      author_association: "CONTRIBUTOR",
      user: { login: "author", type: "User" },
      labels: [{ name: "bug" }],
    },
    repository: { full_name: "repo" in c ? c.repo : REPO },
    installation: c.installation,
  };
}

function ready(): void {
  activateRepo(REPO, 1);
  markKnowledgeBuilt(REPO, "abc123");
}

function policy(value: unknown): void {
  ready();
  updateRepoSettings(REPO, { review_policy_json: JSON.stringify(value) });
}

const installation = { id: 55, app_slug: "my-app" };

const scenarios: Record<string, { setup?: () => void; calls: Comment[] }> = {
  "ignored payloads": {
    setup: ready,
    calls: [
      { action: "edited" },
      { repo: undefined },
      { number: undefined },
      { id: undefined },
      { id: {} },
    ],
  },
  "bot comment": { setup: ready, calls: [{ userType: "Bot" }] },
  "repository unknown": {
    calls: [
      { body: "/co-maintainer skip-this-commit" },
      { body: "hello" },
      { body: "@co-maintainer why?" },
    ],
  },
  "repository inactive": {
    setup: () => {
      ready();
      deactivateRepoByGithub(REPO);
    },
    calls: [
      { body: "/co-maintainer skip-this-commit", installation },
      { body: "/co-maintainer review" },
      { body: "hello" },
    ],
  },
  "skip commands": {
    setup: ready,
    calls: [
      { body: "/co-maintainer skip-this-commit", association: "NONE" },
      { body: "/co-maintainer skip-this-commit", installation },
      { body: "/co-maintainer skip-this-pr", id: "101" },
    ],
  },
  "request not allowed": {
    setup: ready,
    calls: [{ body: "/co-maintainer review", association: "NONE" }],
  },
  request: {
    setup: ready,
    calls: [
      { body: "/co-maintainer review", installation },
      { body: "/co-maintainer review", id: 101 },
    ],
  },
  "request turns reviews back on": {
    setup: () => {
      ready();
      setPrReviewsOff(REPO, 7, "octocat");
    },
    calls: [{ body: "/co-maintainer review", installation }],
  },
  mentions: {
    setup: ready,
    calls: [
      { body: "no mention" },
      { body: "@my-app why?", installation },
      { body: "@my-app why?", installation },
      { body: "@co-maintainer-dev why?", id: 101 },
      { association: "NONE", id: 102 },
    ],
  },
  "mention limit, then a redelivery": {
    setup: () => policy({ default: "review", mentionLimitPerPersonPerPr: 1 }),
    calls: [{}, { id: 101 }, {}],
  },
};

async function withTempDb(fn: () => void): Promise<void> {
  // Under the test file's temp home, which is removed after the last test.
  const dir = `${home}/db-${++databases}`;
  mkdirPathSync(dir);
  const restore = setEnvFor({
    CM_APP_DB: `${dir}/app.db`,
    CM_CONFIG_PATH: `${dir}/config.json`,
  });
  try {
    await openAppDb();
    fn();
  } finally {
    restore();
    await closeAppDb();
  }
}

/** The statements `fn` prepares and the lines it prints. */
function watched<T>(fn: () => T) {
  const db = getAppDb();
  const prepare = db.prepare;
  const { log, warn, error } = console;
  const sql: string[] = [];
  const lines: string[] = [];
  db.prepare = ((text: string) => {
    sql.push(text.replace(/\s+/g, " ").trim());
    return prepare.call(db, text);
  }) as typeof db.prepare;
  console.log =
    console.warn =
    console.error =
      (...args: unknown[]) => {
        lines.push(args.join(" "));
      };
  try {
    return { result: fn(), sql, lines };
  } finally {
    db.prepare = prepare;
    Object.assign(console, { log, warn, error });
  }
}

function rows(sql: string): Record<string, unknown>[] {
  return getAppDb().prepare<Record<string, unknown>>(sql).all();
}

function written(): unknown {
  return {
    jobs: rows("SELECT * FROM jobs ORDER BY rowid"),
    replies: rows("SELECT * FROM reply_requests ORDER BY rowid"),
    repos: rows("SELECT full_name, installation_id FROM repos"),
    subjects: rows("SELECT * FROM subjects"),
    audit: rows("SELECT * FROM audit_log"),
  };
}

/** Random ids are numbered by first appearance and times are blanked. */
function stable(value: unknown): unknown {
  const ids: string[] = [];
  return JSON.parse(
    JSON.stringify(value)
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
        if (!ids.includes(id)) ids.push(id);
        return `id-${ids.indexOf(id) + 1}`;
      }),
  );
}

async function run<C>(
  all: Record<string, { setup?: () => void; calls: C[] }>,
  dispatch: (call: C, deliveryId: string) => unknown,
): Promise<unknown> {
  const seen: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(all)) {
    await withTempDb(() => {
      scenario.setup?.();
      const calls = scenario.calls.map((comment, index) => {
        const { result, sql, lines } = watched(() =>
          dispatch(comment, `d-${index}`),
        );
        // A string, so the order of the answer's keys is compared too.
        return { answer: JSON.stringify(result), sql, lines };
      });
      seen[name] = { calls, written: written() };
    });
  }
  return stable(seen);
}

function compare(seen: unknown, file: URL): void {
  if (getEnv("CM_WRITE_EXPECTED")) {
    writeFileSync(file, `${JSON.stringify(seen, null, 2)}\n`);
  }
  assert.deepEqual(seen, JSON.parse(readFileSync(file, "utf8")));
}

test("an issue comment keeps its answers, statement order and writes", async () => {
  const seen = await run(scenarios, (comment, deliveryId) =>
    dispatchGithubEvent("issue_comment", payload(comment), deliveryId),
  );
  compare(seen, EXPECTED);
});

test("a failed job write reaches the caller from every comment step", async () => {
  for (const body of [
    "/co-maintainer skip-this-commit",
    "/co-maintainer review",
    "@co-maintainer why?",
  ]) {
    await withTempDb(() => {
      ready();
      setPrReviewsOff(REPO, 7, "octocat");
      const db = getAppDb();
      const prepare = db.prepare;
      db.prepare = ((text: string) => {
        if (text.includes("INSERT INTO jobs")) {
          throw new Error("jobs are closed");
        }
        return prepare.call(db, text);
      }) as typeof db.prepare;
      assert.throws(
        () => dispatchGithubEvent("issue_comment", payload({ body }), "d-1"),
        /jobs are closed/,
      );
      db.prepare = prepare;
      assert.deepEqual(rows("SELECT * FROM jobs"), []);
      assert.deepEqual(rows("SELECT * FROM reply_requests"), []);
    });
  }
});

const REVIEW_EXPECTED = new URL(
  "./webhook_review_comment_steps.expected.json",
  import.meta.url,
);
const FINDING = "finding-comment";

type ReviewComment = {
  body?: string;
  association?: string;
  id?: unknown;
  parent?: unknown;
  login?: string;
  userType?: string;
  action?: string;
  repo?: string;
  number?: number;
  line?: number;
  installation?: Record<string, unknown>;
  maxDiffLines?: number;
  /** Marks the reply job of this comment as posted under this comment id. */
  postedBefore?: { sourceId: string; as: string };
};

function reviewComment(c: ReviewComment, deliveryId: string) {
  if (c.postedBefore) {
    const { sourceId, as } = c.postedBefore;
    const request = findReplyRequest(REPO, "review_comment", sourceId);
    assert.ok(request, `no reply request for ${sourceId}`);
    setReplyStatus(request.id, "posted", { posted_comment_id: as });
  }
  return dispatchGithubEvent(
    "pull_request_review_comment",
    {
      action: c.action ?? "created",
      comment: {
        id: "id" in c ? c.id : 100,
        in_reply_to_id: "parent" in c ? c.parent : FINDING,
        body: c.body ?? "why?",
        path: "src/app.ts",
        line: c.line,
        original_line: 9,
        commit_id: "head",
        author_association: c.association ?? "OWNER",
        user: { login: c.login ?? "octocat", type: c.userType ?? "User" },
      },
      pull_request: {
        number: "number" in c ? c.number : 7,
        draft: false,
        additions: 3,
        deletions: 2,
        changed_files: 1,
        author_association: "CONTRIBUTOR",
        user: { login: "author", type: "User" },
        head: { sha: "head", repo: { full_name: REPO } },
        base: { ref: "main" },
        labels: [{ name: "bug" }],
      },
      repository: { full_name: "repo" in c ? c.repo : REPO },
      installation: c.installation,
    },
    deliveryId,
    c.maxDiffLines,
  );
}

/** One posted finding, the root of the thread replied in. */
function finding(): void {
  insertReview({
    id: "review-1",
    repo: REPO,
    prNumber: 7,
    jobId: "job-1",
    headSha: "earlier",
    baseSha: "base",
    scope: "whole-pr",
    model: "fake",
  });
  setReviewStatus("review-1", "posted");
  insertFinding({
    id: "finding-1",
    reviewId: "review-1",
    severity: "P1",
    path: "src/app.ts",
    lineFrom: 4,
    lineTo: 4,
    title: "Bad branch",
    bodyMd: "The branch is wrong.",
  });
  setFindingPosted("finding-1", FINDING);
}

function thread(): void {
  ready();
  finding();
}

const dismiss = "/co-maintainer dismiss false positive";

const reviewScenarios: Record<
  string,
  { setup?: () => void; calls: ReviewComment[] }
> = {
  "ignored payloads": {
    setup: thread,
    calls: [
      { action: "edited", installation },
      { repo: undefined },
      { number: undefined },
    ],
  },
  "bot comment": {
    setup: thread,
    calls: [{ userType: "Bot", body: dismiss, installation }],
  },
  "no thread, so a review wake": {
    setup: thread,
    calls: [
      { parent: undefined, body: dismiss, installation },
      { id: undefined, body: dismiss },
      { id: {} },
      { parent: {} },
      { parent: "someone-else" },
      { parent: undefined, maxDiffLines: 1 },
    ],
  },
  "dismiss not allowed": {
    setup: thread,
    calls: [{ body: dismiss, association: "NONE", installation }],
  },
  "dismiss not allowed, with listed skippers": {
    setup: () => {
      policy({ default: "review", skippers: ["MEMBER", "COLLABORATOR"] });
      finding();
    },
    calls: [{ body: dismiss, association: "NONE" }],
  },
  dismiss: {
    setup: thread,
    calls: [
      { body: dismiss, installation },
      { body: dismiss, id: "101", parent: 55 },
      { body: dismiss },
    ],
  },
  "repository unknown": {
    setup: finding,
    calls: [{ body: dismiss, installation }, { id: 101 }],
  },
  "repository inactive": {
    setup: () => {
      thread();
      deactivateRepoByGithub(REPO);
    },
    calls: [
      { body: dismiss, installation },
      { id: 101 },
      { body: dismiss, id: 102, parent: "someone-else" },
    ],
  },
  "thread replies": {
    setup: thread,
    calls: [
      { association: "NONE" },
      { association: "NONE", login: "author", installation, line: 4 },
      { association: "COLLABORATOR", id: "101", body: "x".repeat(20_001) },
      { id: 102 },
      { id: 102 },
      {
        id: 103,
        parent: "bot-reply",
        postedBefore: { sourceId: "102", as: "bot-reply" },
      },
    ],
  },
  "thread reply limit, then a redelivery": {
    setup: () => {
      policy({ default: "review", mentionLimitPerPersonPerPr: 1 });
      finding();
    },
    calls: [{}, { id: 101 }, {}],
  },
};

test("a review comment keeps its answers, statement order and writes", async () => {
  compare(await run(reviewScenarios, reviewComment), REVIEW_EXPECTED);
});

test("a failed job write reaches the caller from every review comment step", async () => {
  const calls: ReviewComment[] = [
    { body: dismiss },
    {},
    { parent: "someone-else" },
  ];
  for (const call of calls) {
    await withTempDb(() => {
      ready();
      finding();
      const db = getAppDb();
      const prepare = db.prepare;
      db.prepare = ((text: string) => {
        if (text.includes("INSERT INTO jobs")) {
          throw new Error("jobs are closed");
        }
        return prepare.call(db, text);
      }) as typeof db.prepare;
      try {
        assert.throws(() => reviewComment(call, "d-1"), /jobs are closed/);
      } finally {
        db.prepare = prepare;
      }
      assert.deepEqual(rows("SELECT * FROM jobs"), []);
      assert.deepEqual(rows("SELECT * FROM reply_requests"), []);
    });
  }
});
