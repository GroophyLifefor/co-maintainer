/** Pins the HTML of the repository Settings page byte for byte, so that moving
 * its code around cannot change what the browser receives. The digests were
 * taken from the page before `renderRepoSettings` was split into functions. A
 * change to the page on purpose updates them: a failure prints the new one. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renderRepoSettings } from "./repo_settings.ts";
import { layout } from "./layout.ts";
import { inPermitScope, setAnswers, type Answers } from "../allows.ts";
import { type RepoConfig, writeUserConfig } from "../../config.ts";
import type { RepoRow } from "../../store/rows.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { appendLog } from "../../store/job_logs.ts";
import { insertJob, setJobStatus } from "../../store/jobs.ts";
import { withDefaults } from "../../services/review_policy.ts";
import { deleteEnv, setEnv, tempDirSync } from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

const REPO = "acme/widgets";

/** A Member who sees the repository and may change nothing on it. */
const READ_ONLY: Answers = {
  plain: new Set(["self.account"]),
  repos: new Map([[REPO, new Set(["repo.view"])]]),
  teams: new Set(),
};

function row(changes: Partial<RepoRow>): RepoRow {
  return {
    full_name: REPO,
    installation_id: 7,
    active: 1,
    auto_review: 1,
    review_scope: "whole-pr",
    skip_drafts: 1,
    skip_bots: 1,
    knowledge_built_at: "2026-01-01T00:00:00.000Z",
    knowledge_base_sha: "abc",
    settings: "{}",
    created_at: "2026-01-01T00:00:00.000Z",
    use_codegraph: 0,
    review_policy_json: null,
    ...changes,
  };
}

type State = {
  name: string;
  row: RepoRow;
  config: RepoConfig;
  probe?: Record<string, unknown>;
  answers?: Answers;
  /** Proof that the state renders what its name says. */
  shows: RegExp;
  sha256: string;
};

const STATES: State[] = [
  {
    name: "an admin, a template policy",
    row: row({
      review_policy_json: '"trusted-auto"',
      review_scope: "smart",
      use_codegraph: 1,
      watch_open_issues: 0,
      watch_push_mode: "cancel-and-merge",
    }),
    config: {
      ai: "anthropic",
      highModel: "claude-high",
      reviewBlocking: "severity",
      reviewSystemPrompt: "Keep </textarea> and <script> as text.",
      reviewExclude: "^dist/",
      remakeCronDraft: "not a cron",
      ghConcurrent: 8,
      aiConcurrent: 4,
      companions: ["acme/tools"],
    },
    probe: { pullRequests: 40, commits: 200 },
    shows: /value="trusted-auto" selected/,
    sha256: "f4c3e09d8ae0cc0c8c2c1c635108a5f88aa9b145fb6903c5867efb2a6ea48360",
  },
  {
    name: "an admin, custom rules",
    row: row({
      review_policy_json: JSON.stringify(
        withDefaults({ rules: [], default: "skip" }),
      ),
      review_scope: "incremental",
    }),
    config: {
      remakeCron: "0 3 * * 1",
      reviewEvent: "comment",
      reviewReferences: true,
      mcpAllowForks: true,
      diagramRuntime: "plantuml",
      plantumlOutputFormat: "png",
    },
    shows: /value="custom" selected/,
    sha256: "af0f1d6b0b28f278f7e13e3f34a62be858acf4d0609e7cbc1e26d810b04db48f",
  },
  {
    name: "an admin, the simple switches",
    row: row({
      review_policy_json: '"legacy"',
      skip_bots: 0,
      knowledge_built_at: null,
    }),
    config: {},
    shows: /id="switches"/,
    sha256: "0d2b1894188763b0d6e05173b88c84c4b28b5878f3630b7fc1b6fd7599127e0a",
  },
  {
    name: "a Member who can only read",
    row: row({ review_policy_json: '"everyone"' }),
    config: { remakeCron: "0 3 * * *" },
    answers: READ_ONLY,
    shows: /id="policy-card"/,
    sha256: "3657620658f8d5787e21ada6890ea8b4baacb10de02e8124990f7cf36e03da25",
  },
];

/** The part of the page this module writes: what is left once the frame
 * `layout` puts around it, with its version and styles, is taken off. */
async function pageBody(state: State): Promise<string> {
  return await inPermitScope(async () => {
    if (state.answers) setAnswers(state.answers);
    const response = renderRepoSettings(
      "alice",
      state.row,
      state.config,
      state.probe,
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    const page = await response.text();
    const [head, tail] = layout({
      title: `Settings · ${REPO}`,
      username: "alice",
      active: "/",
      body: "\u0000",
    }).split("\u0000") as [string, string];
    assert.ok(page.startsWith(head), "the frame above the page changed");
    assert.ok(page.endsWith(tail), "the frame below the page changed");
    return page.slice(head.length, page.length - tail.length);
  });
}

test("the settings page is the same HTML, byte for byte", async (t) => {
  // The schedule line names the next run, so the clock stands still.
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-01-15T12:00:00.000Z"),
  });
  // A setting from the machine's environment would show up on the page.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("CO_MAINTAINER_")) deleteEnv(name);
  }
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  await openAppDb();
  t.after(closeAppDb);
  await writeUserConfig({
    auth: "pat",
    ai: "openrouter",
    highModel: "vendor/high",
    lowModel: "vendor/low:free",
  });
  // The last sync waited, so the page carries the notice about it.
  insertJob({ id: "last-sync", type: "remake", repo: REPO });
  setJobStatus("last-sync", "done");
  appendLog(
    "last-sync",
    "warn",
    JSON.stringify({
      type: "rate_limit_wait",
      service: "github",
      stage: "fetch pull requests",
      reason: "403 rate limit",
      seconds: 90,
    }),
  );

  for (const state of STATES) {
    await t.test(state.name, async () => {
      const body = await pageBody(state);
      assert.match(body, state.shows);
      assert.equal(body.includes('id="save-policy"'), !state.answers);
      assert.equal(
        createHash("sha256").update(body).digest("hex"),
        state.sha256,
      );
    });
  }
});
