/** What `maybeEnqueueReview` answers, which statements it runs on app.db and
 * in which order, and which jobs it writes, in one scenario per branch and per
 * pair of skip rules that both apply. Compared with a committed file. */
import { readFileSync, writeFileSync } from "node:fs";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  deactivateRepoByGithub,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { setPrReviewsOff } from "../store/subjects.ts";
import { maybeEnqueueReview } from "./webhook.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const EXPECTED = new URL(
  "./webhook_enqueue_steps.expected.json",
  import.meta.url,
);
const REPO = "acme/widgets";

type Input = Parameters<typeof maybeEnqueueReview>[0];

function input(overrides: Partial<Input> = {}): Input {
  return {
    repo: REPO,
    prNumber: 7,
    draft: false,
    bot: false,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    deliveryId: "d-1",
    trigger: "opened",
    ...overrides,
  };
}

async function withTempDb(fn: () => void): Promise<void> {
  const original = getEnv("CM_APP_DB");
  const originalConfig = getEnv("CM_CONFIG_PATH");
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  setEnv("CM_CONFIG_PATH", `${tempDirSync()}/config.json`);
  try {
    await openAppDb();
    fn();
  } finally {
    // Put the paths back before closing, so a failed close cannot leak them.
    if (original === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", original);
    if (originalConfig === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", originalConfig);
    await closeAppDb();
  }
}

function ready(knowledge = true): void {
  activateRepo(REPO, 1);
  if (knowledge) markKnowledgeBuilt(REPO, "abc123");
}

function policy(value: unknown): void {
  updateRepoSettings(REPO, { review_policy_json: JSON.stringify(value) });
}

function posted(head: string, round = 1): void {
  insertReview({
    id: "rev-1",
    repo: REPO,
    prNumber: 7,
    jobId: "job-rev-1",
    headSha: head,
    baseSha: "base",
    scope: "whole-pr",
    model: "fake",
    round,
  });
  setReviewStatus("rev-1", "posted");
}

/** Every statement `fn` prepares, on one line each. */
function statements<T>(fn: () => T): { result: T; sql: string[] } {
  const db = getAppDb();
  const prepare = db.prepare;
  const sql: string[] = [];
  db.prepare = ((text: string) => {
    sql.push(text.replace(/\s+/g, " ").trim());
    return prepare.call(db, text);
  }) as typeof db.prepare;
  try {
    return { result: fn(), sql };
  } finally {
    db.prepare = prepare;
  }
}

function jobs(): unknown[] {
  return getAppDb()
    .prepare<Record<string, unknown>>(
      `SELECT type, repo, pr_number, status, args, delivery_id, queue_key
         FROM jobs ORDER BY rowid`,
    )
    .all();
}

const request = { reaction: `repos/${REPO}/issues/7/reactions` };
const onRequestHead = { default: "on-request", approvalScope: "head" };
const onRequestCarry = { default: "on-request", approvalScope: "pull-request" };
const skipDrafts = {
  rules: [{ name: "drafts", when: { draft: true }, action: "skip" }],
  default: "review",
};

const scenarios: Record<
  string,
  { setup: () => void; calls: Partial<Input>[] }
> = {
  "repository unknown": { setup: () => {}, calls: [{}] },
  "repository inactive, reviews also off": {
    setup: () => {
      ready();
      deactivateRepoByGithub(REPO);
      setPrReviewsOff(REPO, 7, "octocat");
    },
    calls: [{}],
  },
  "reviews off, policy would skip and no knowledge": {
    setup: () => {
      ready(false);
      policy(skipDrafts);
      setPrReviewsOff(REPO, 7, "octocat");
    },
    calls: [
      { draft: true, headSha: "h1" },
      { draft: true, headSha: "h1" },
      { deliveryId: "d-2" },
    ],
  },
  "policy skip before no knowledge": {
    setup: () => {
      ready(false);
      policy(skipDrafts);
    },
    calls: [{ draft: true, request }],
  },
  "on request before no knowledge": {
    setup: () => {
      ready(false);
      policy(onRequestHead);
    },
    calls: [{}],
  },
  "on request, asked for": {
    setup: () => {
      ready();
      policy(onRequestHead);
    },
    calls: [{ request, trigger: "request-label" }],
  },
  "on request, earlier review, head scope": {
    setup: () => {
      ready();
      policy(onRequestHead);
      posted("h1");
    },
    calls: [{ headSha: "h2" }],
  },
  "on request, earlier review carries": {
    setup: () => {
      ready();
      policy(onRequestCarry);
      posted("h1");
    },
    calls: [{ headSha: "h2" }],
  },
  "on request, queued job carries": {
    setup: () => {
      ready();
      policy(onRequestCarry);
    },
    calls: [{ request }, { deliveryId: "d-2" }],
  },
  "no knowledge before no changed files": {
    setup: () => ready(false),
    calls: [{ changedFiles: 0 }],
  },
  "no changed files before diff too large": {
    setup: () => ready(),
    calls: [{ changedFiles: 0, maxDiffLines: 1 }],
  },
  "diff too large before same head": {
    setup: () => {
      ready();
      posted("h1");
    },
    calls: [{ maxDiffLines: 11, trigger: "review", headSha: "h1" }],
  },
  "diff at the limit": {
    setup: () => ready(),
    calls: [{ maxDiffLines: 12 }],
  },
  "same head before round limit": {
    setup: () => {
      ready();
      policy({ default: "review", maxRounds: 1 });
      posted("h1");
    },
    calls: [
      { trigger: "review", headSha: "h1" },
      { trigger: "review-comment", headSha: "h1" },
      { trigger: "review", headSha: "h2" },
      { trigger: "review" },
      { trigger: "synchronize", headSha: "h1" },
    ],
  },
  "below the round limit": {
    setup: () => {
      ready();
      policy({ default: "review", maxRounds: 2 });
      posted("h1");
    },
    calls: [{ trigger: "synchronize", headSha: "h1" }],
  },
  "enqueued, then debounced": {
    setup: () => ready(),
    calls: [{}, { deliveryId: "d-2", changedFiles: -1 }],
  },
};

async function run(): Promise<Record<string, unknown>> {
  const seen: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(scenarios)) {
    await withTempDb(() => {
      scenario.setup();
      const ids: string[] = [];
      const calls = scenario.calls.map((overrides) => {
        const { result, sql } = statements(() =>
          maybeEnqueueReview(input(overrides)),
        );
        // Job ids are random: number them in the order they appear.
        if (result.jobId && !ids.includes(result.jobId)) {
          ids.push(result.jobId);
        }
        const answer = result.jobId
          ? { ...result, jobId: `job-${ids.indexOf(result.jobId) + 1}` }
          : result;
        // A string, so the order of the answer's keys is compared too.
        return { answer: JSON.stringify(answer), sql };
      });
      seen[name] = { calls, jobs: jobs() };
    });
  }
  return seen;
}

test("maybeEnqueueReview keeps its answers, statement order and jobs", async () => {
  const seen = await run();
  if (getEnv("CM_WRITE_EXPECTED")) {
    writeFileSync(EXPECTED, `${JSON.stringify(seen, null, 2)}\n`);
  }
  // app.db rows have no prototype, so both sides go through JSON.
  assert.deepEqual(
    JSON.parse(JSON.stringify(seen)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});

test("maybeEnqueueReview lets a failed job write reach the caller", async () => {
  await withTempDb(() => {
    ready();
    const db = getAppDb();
    const prepare = db.prepare;
    db.prepare = ((text: string) => {
      if (text.includes("INSERT INTO jobs")) throw new Error("jobs are closed");
      return prepare.call(db, text);
    }) as typeof db.prepare;
    assert.throws(() => maybeEnqueueReview(input()), /jobs are closed/);
    setPrReviewsOff(REPO, 7, "octocat");
    assert.throws(() => maybeEnqueueReview(input()), /jobs are closed/);
    db.prepare = prepare;
    assert.deepEqual(jobs(), []);
  });
});
