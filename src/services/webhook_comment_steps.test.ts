/** What an `issue_comment` on a pull request answers, which statements it
 * runs on app.db and in which order, what it writes and what it prints, in one
 * scenario per branch. Compared with a committed file. */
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

async function run(): Promise<unknown> {
  const seen: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(scenarios)) {
    await withTempDb(() => {
      scenario.setup?.();
      const calls = scenario.calls.map((comment, index) => {
        const { result, sql, lines } = watched(() =>
          dispatchGithubEvent("issue_comment", payload(comment), `d-${index}`),
        );
        // A string, so the order of the answer's keys is compared too.
        return { answer: JSON.stringify(result), sql, lines };
      });
      seen[name] = { calls, written: written() };
    });
  }
  return stable(seen);
}

test("an issue comment keeps its answers, statement order and writes", async () => {
  const seen = await run();
  if (getEnv("CM_WRITE_EXPECTED")) {
    writeFileSync(EXPECTED, `${JSON.stringify(seen, null, 2)}\n`);
  }
  assert.deepEqual(seen, JSON.parse(readFileSync(EXPECTED, "utf8")));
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
