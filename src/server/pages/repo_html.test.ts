/** Pins the HTML of the repository overview byte for byte, so that moving its
 * code around cannot change what the browser receives. The digests were taken
 * from the page before `renderRepo` was split into functions. A change to the
 * page on purpose updates them: a failure prints the new one. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { renderRepo } from "./repo.ts";
import { layout } from "./layout.ts";
import { inPermitScope, setAnswers } from "../allows.ts";
import { setRepoView } from "../../util/repo_scope.ts";
import { writeUserConfig } from "../../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../../store/app_db.ts";
import { recordDelivery } from "../../store/deliveries.ts";
import { deleteEnv, setEnv } from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

const home = isolateTestFile();

/** The repository with a webhook delivery, and one that never had one. */
const REPO = "acme/widgets";
const QUIET = "acme/quiet";
const PUBLIC_URL = "https://example.com/github/webhook";
const LOCAL_URL = "http://localhost:8787/github/webhook?a=1&b=<2>";
const AT = "2026-01-14T09:00:00.000Z";

type Data = Parameters<typeof renderRepo>[1];

function data(name: string, changes: Record<string, unknown> = {}): Data {
  const { repo, ...rest } = changes;
  return {
    repo: {
      full_name: name,
      auto_review: 1,
      review_scope: "whole-pr",
      review_policy_json: null,
      knowledge_built_at: "2026-01-01T00:00:00.000Z",
      skip_drafts: 1,
      skip_bots: 1,
      ...(repo as object),
    },
    drift: undefined,
    stats: {
      pullRequests: 0,
      completed: 0,
      avgDurationMs: 0,
      costUsd: 0,
      unknownCost: 0,
    },
    openFailures: 0,
    bySeverity: [],
    recentPulls: [],
    latestJob: undefined,
    ruleEvents: [],
    ...rest,
  } as unknown as Data;
}

const BUSY = {
  repo: { review_scope: "incremental" },
  drift: {
    prs_since: 2,
    prs_updated: 1,
    commits_since: 100000,
    files_changed: 100000,
  },
  stats: {
    pullRequests: 3,
    completed: 5,
    avgDurationMs: 90000,
    costUsd: 1.25,
    unknownCost: 1,
  },
  openFailures: 2,
  bySeverity: [
    { severity: "P1", findings: 2 },
    { severity: "P3", findings: 1 },
  ],
  recentPulls: [
    {
      pr_number: 7,
      created_at: AT,
      findings_count: 2,
      round: 2,
      severities: ["P1", "P3", "P1"],
    },
    {
      pr_number: 8,
      created_at: AT,
      findings_count: 0,
      round: 1,
      severities: [],
    },
  ],
  ruleEvents: [
    {
      rule_id: "R1",
      by_rule_id: "R2",
      at: AT,
      detail_json: '{"sources":["#4"],"newest":"#9","dropped":true}',
    },
    { rule_id: "R3", by_rule_id: null, at: AT, detail_json: "not json" },
  ],
};

type State = {
  name: string;
  data: Data;
  webhookUrl: string;
  commitWatch?: string;
  /** A Member who sees the repository, may not sync it or see its costs. */
  member?: boolean;
  /** Proof that the state renders what its name says. */
  shows: RegExp;
  sha256: string;
};

const STATES: State[] = [
  {
    name: "reviews, drift, failures, rule events and a receiving webhook",
    data: data(REPO, BUSY),
    webhookUrl: PUBLIC_URL,
    commitWatch: '<div id="commit-watch">watching</div>',
    shows: /Update recommended[\s\S]*Receiving[\s\S]*commit-watch/,
    sha256: "b460f9fcb93754c33015dea6caf17a3c942270fd02c17bc3917e78247d197668",
  },
  {
    name: "a guide that is behind with automatic review off",
    data: data(REPO, {
      ...BUSY,
      repo: { review_scope: "incremental", auto_review: 0 },
    }),
    webhookUrl: PUBLIC_URL,
    shows: /Automatic review is off[\s\S]*Update recommended/,
    sha256: "168f019bff0c121dd848efc323b97aaaf3ed839b6fcd575a4590bb3b3d1b3df5",
  },
  {
    name: "nothing yet, no delivery",
    data: data(QUIET, {
      repo: { auto_review: 0, knowledge_built_at: null },
      drift: { prs_since: 0, prs_updated: 0, commits_since: 0 },
    }),
    webhookUrl: PUBLIC_URL,
    shows: /No webhook delivery yet\.[\s\S]*No reviews yet/,
    sha256: "6c3e67650bbf96a94ae5319c9664f027900e267259e2317c89e1b0e00d3176a9",
  },
  {
    name: "an unreachable address with a delivery",
    data: data(REPO, { repo: { review_scope: "smart" } }),
    webhookUrl: LOCAL_URL,
    shows: /GitHub cannot reach this address[\s\S]*Not receiving/,
    sha256: "c2389e92e2f3544fabf6046ad388788728750fba2d341c9e60e5217b90c000a5",
  },
  {
    name: "an unreachable address with no delivery",
    data: data(QUIET),
    webhookUrl: LOCAL_URL,
    shows: /Last webhook delivery: never\. Change the URL/,
    sha256: "f5023f1bdc605b469642bf12610d30c59278207fd2be3fb350ee06a5e9cb8d66",
  },
  {
    name: "a Member without sync or costs",
    data: data(REPO, BUSY),
    webhookUrl: PUBLIC_URL,
    member: true,
    shows: /class="grid-3"/,
    sha256: "f0546ea6398232bec54fe7cb4bcda359017f75170eea2d72c6f3ab768d72b1bc",
  },
];

/** The part of the page this module writes: what is left once the frame
 * `layout` puts around it, with its version and styles, is taken off. */
async function pageBody(state: State): Promise<string> {
  return await inPermitScope(async () => {
    if (state.member) {
      setAnswers({
        plain: new Set(["self.account"]),
        repos: new Map([[REPO, new Set(["repo.view"])]]),
        teams: new Set(),
      });
      setRepoView({
        visible: new Set([REPO]),
        led: new Set(),
        costs: new Set(),
        linked: true,
        failed: false,
        sso: false,
      });
    }
    const response = renderRepo(
      "alice",
      state.data,
      state.webhookUrl,
      state.commitWatch,
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    const page = await response.text();
    const [head, tail] = layout({
      title: `${state.data.repo.full_name} · co-maintainer`,
      username: "alice",
      active: "/",
      body: "\u0000",
    }).split("\u0000") as [string, string];
    assert.ok(page.startsWith(head), "the frame above the page changed");
    assert.ok(page.endsWith(tail), "the frame below the page changed");
    return page.slice(head.length, page.length - tail.length);
  });
}

/** The environment, database, config and the one delivery every state is
 * rendered against. */
async function seed(): Promise<void> {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("CO_MAINTAINER_")) deleteEnv(name);
  }
  setEnv("CM_APP_DB", `${home}/app.db`);
  setEnv("CM_CONFIG_PATH", `${home}/config.json`);
  await openAppDb();
  await writeUserConfig({
    auth: "gh",
    ai: "none",
    reviewBlocking: "severity",
    repos: { [QUIET]: { reviewBlocking: "model" } },
  });
  recordDelivery({
    deliveryId: "d1",
    event: "pull_request",
    repo: REPO,
    outcome: "queued",
  });
}

test("the repository overview is the same HTML, byte for byte", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-01-15T12:00:00.000Z"),
  });
  await seed();
  t.after(closeAppDb);

  for (const state of STATES) {
    await t.test(state.name, async () => {
      const body = await pageBody(state);
      assert.match(body, state.shows);
      assert.equal(body.includes('id="remake"><'), !state.member);
      assert.equal(
        createHash("sha256").update(body).digest("hex"),
        state.sha256,
      );
    });
  }
});

/** The config file and last delivery reads of one `renderRepo` call. */
function countReads(t: TestContext, page: Data) {
  const config = t.mock.method(fs, "readFileSync");
  const queries = t.mock.method(getAppDb(), "prepare");
  syncBuiltinESMExports();
  try {
    renderRepo("alice", page, PUBLIC_URL);
    return {
      config: config.mock.calls.filter(
        (call) => call.arguments[0] === `${home}/config.json`,
      ).length,
      delivery: queries.mock.calls.filter((call) =>
        String(call.arguments[0]).includes("FROM deliveries"),
      ).length,
    };
  } finally {
    config.mock.restore();
    queries.mock.restore();
    syncBuiltinESMExports();
  }
}

test("one overview reads the config file and the last delivery as often as before", async (t) => {
  await seed();
  t.after(closeAppDb);
  // A repository with a review policy of its own: the config is read for the
  // blocking line alone.
  const own = data(REPO, { repo: { review_policy_json: '"legacy"' } });
  assert.deepEqual(countReads(t, own), { config: 1, delivery: 1 });
  // Without one, the review gate reads the config once more for the
  // account's policy.
  assert.deepEqual(countReads(t, data(REPO)), { config: 2, delivery: 1 });
});

test("the overview fails on the webhook read when the database is closed", async () => {
  await closeAppDb();
  assert.throws(
    () => renderRepo("alice", data(REPO), PUBLIC_URL),
    (error: Error) => /lastDeliveryForRepo/.test(error.stack ?? ""),
  );
});
