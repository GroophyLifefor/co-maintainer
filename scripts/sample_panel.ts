/** The sample panel: the real `co-maintainer serve` against a throwaway
 * config, repo directory and app.db seeded with one repository. The dashboard
 * browser smoke and the panel design audits both start it from here, so they
 * see the same data and the same list of pages. */
import { createServer } from "node:net";
import { join } from "node:path";
import { openAppDb, closeAppDb } from "../src/store/app_db.ts";
import { writeUserConfig } from "../src/config.ts";
import { activateRepo, markKnowledgeBuilt } from "../src/store/repos.ts";
import { insertReview, setReviewStatus } from "../src/store/reviews.ts";
import { KNOWN_COST } from "../src/testing/fixtures/cost.ts";
import { insertFinding } from "../src/store/findings.ts";
import { insertJob, setJobStatus } from "../src/store/jobs.ts";
import { appendLog } from "../src/store/job_logs.ts";
import { upsertDrift } from "../src/store/drift.ts";
import { recordDelivery } from "../src/store/deliveries.ts";
import {
  commandSpawn,
  makeTempDir,
  mkdir,
  remove,
  setEnv,
  writeTextFile,
} from "../src/util/runtime.ts";
import { cacheSet } from "../src/store/cache_db.ts";
import { Database } from "../src/store/sqlite.ts";
import { runtimeExecPath, runtimeRunArgs } from "../src/testing/runtime.ts";

export const PASSWORD = "dashboard-smoke-pass";
export const REPO = "acme/widgets";
export const RUN_JOB = "job-live-smoke";
// punctuation: code, a line of source code sent to the dashboard as a long code sample
const LONG_CODE = `const veryLong = "${"x".repeat(300)}";`;
export const GUIDE = [
  "# Review guide",
  "",
  "Keep **helpers** honest.",
  "",
  "## Rules",
  "",
  "- Match nodes by `id`.",
  "- Add a test for every change.",
  "",
  "```ts",
  LONG_CODE,
  "```",
  "",
].join("\n");

export const PAGES = [
  "/",
  "/setup",
  "/setup?step=look",
  "/repos/new",
  "/activity",
  "/activity?status=failed",
  "/activity?status=failed&settled=1",
  "/activity?kind=review&q=widgets&from=2000-01-01",
  "/activity?own=1",
  "/findings",
  "/findings?state=all&severity=P1",
  "/analytics",
  "/usage?range=90d&repo=acme%2Fwidgets&author=octocat",
  "/settings",
  "/activity/job-fail",
  "/activity/job-rev",
  "/__ui",
];

export const REPO_PAGES = [
  `/repos/${REPO}`,
  `/repos/${REPO}/pulls`,
  `/repos/${REPO}/pulls/7`,
  `/repos/${REPO}/findings`,
  `/repos/${REPO}/findings?state=all&pr=7&q=a`,
  `/repos/${REPO}/knowledge`,
  `/repos/${REPO}/settings`,
  `/repos/${REPO}/remote`,
  `/repos/${REPO}/pushes`,
];

export const SETTINGS_PAGES = [
  "/settings/ai",
  "/settings/github",
  "/settings/defaults",
  "/settings/remote",
  "/settings/server",
  "/settings/sign-in",
  "/settings/audit",
  "/settings/audit?kind=settings",
  "/settings/danger",
];

/** Pages the smoke reaches on its own way, outside the three lists above.
 * The panel audits read them too. `RUN_JOB` needs `insertRunningJob()`, and
 * `MISSING_PAGE` answers 404. */
export const MISSING_PAGE = "/this-page-does-not-exist";
export const OTHER_PAGES = [
  `/repos/${REPO}/knowledge?view=guide`,
  `/activity/${RUN_JOB}`,
  "/settings/license",
  "/settings/extensions",
  MISSING_PAGE,
];

/** A free port for `serve`, so parallel runs and a busy machine never collide. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  throw new Error(`serve did not come up at ${url} within ${timeoutMs}ms`);
}

/** Every knob `serve` reads for where it keeps state, pointed at the sandbox
 * so the smoke can never touch the machine's real config or databases. */
function sandboxEnv(sandbox: string): Record<string, string | undefined> {
  return {
    ...process.env,
    CM_CONFIG_PATH: join(sandbox, "config.json"),
    CM_REPOS_DIR: join(sandbox, "repos"),
    CM_APP_DB: join(sandbox, "app.db"),
    CM_CLONES_DIR: join(sandbox, "clones"),
    APPDATA: join(sandbox, "appdata"),
    LOCALAPPDATA: join(sandbox, "localappdata"),
    XDG_CONFIG_HOME: join(sandbox, "config"),
    XDG_CACHE_HOME: join(sandbox, "cache"),
    XDG_DATA_HOME: join(sandbox, "data"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.longpaths",
    GIT_CONFIG_VALUE_0: "true",
  };
}

async function seed(): Promise<void> {
  activateRepo(REPO, 9);
  markKnowledgeBuilt(REPO, "abc");
  await cacheSet("state", REPO, "{}");
  await cacheSet("cost", `${REPO}:smoke`, "{}");
  upsertDrift({
    repo: REPO,
    as_of: new Date().toISOString(),
    prs_since: 2,
    prs_updated: 1,
    commits_since: 4,
    files_changed: 3,
  });
  // Terminal states only: a queued job would be picked up by serve's worker
  // loop and reach for GitHub and an AI provider.
  insertJob({ id: "job-fail", type: "remake", repo: REPO });
  setJobStatus("job-fail", "failed", {
    error:
      "Error: remake requires a previous init or remake for this repository",
  });
  insertJob({ id: "job-rev", type: "review", repo: REPO, prNumber: 7 });
  setJobStatus("job-rev", "done");
  // A review that posted but could not update its check run: the job page
  // warns and its Activity row carries a mark.
  appendLog(
    "job-rev",
    "warn",
    "GitHub Check Run update failed: Error: GitHub 404 Not Found",
  );
  appendLog("job-rev", "info", "posted review 4242");
  insertReview({
    id: "rev-old",
    repo: REPO,
    prNumber: 7,
    jobId: "job-old",
    headSha: "oldhead",
    baseSha: "cafebabe",
    scope: "whole-pr",
    model: "fake",
    round: 1,
  });
  setReviewStatus("rev-old", "posted", {
    findings_count: 1,
    ...KNOWN_COST(0.01),
  });
  insertFinding({
    id: "f-old",
    reviewId: "rev-old",
    severity: "P1",
    path: "src/legacy.ts",
    lineFrom: 9,
    lineTo: 9,
    title: "old finding",
    bodyMd: "This finding belongs to an earlier review.",
  });
  insertReview({
    id: "rev-1",
    repo: REPO,
    prNumber: 7,
    jobId: "job-rev",
    headSha: "deadbeef",
    baseSha: "cafebabe",
    scope: "whole-pr",
    model: "fake",
    round: 2,
  });
  setReviewStatus("rev-1", "posted", {
    findings_count: 1,
    ...KNOWN_COST(0.02),
    tokens_in: 12000,
    tokens_out: 3400,
    duration_ms: 90000,
  });
  insertFinding({
    id: "f-1",
    reviewId: "rev-1",
    severity: "P2",
    path: "src/app.ts",
    lineFrom: 4,
    lineTo: 4,
    // Long code in a title: the smoke checks that it wraps.
    title:
      "unused value: call `resolveRepositorySettingsForPullRequestReviewWithFallbackDefaults(repository, pullRequest, options)` once",
    bodyMd: "Use the argument or drop it.",
    firstSeenReviewId: "rev-0",
  });
  // A real free model: cost is known and genuinely $0, unlike the two rounds
  // below whose cost never got recorded. Both must stay visually distinct:
  // "$0.00" here, "unknown" there, never the other way round.
  insertReview({
    id: "rev-free",
    repo: REPO,
    prNumber: 7,
    jobId: "job-free",
    headSha: "f0f0f0f",
    baseSha: "cafebabe",
    scope: "whole-pr",
    model: "fake",
    round: 3,
  });
  setReviewStatus("rev-free", "posted", {
    findings_count: 0,
    ...KNOWN_COST(0),
  });
  insertReview({
    id: "rev-unknown",
    repo: REPO,
    prNumber: 7,
    jobId: "job-unknown",
    headSha: "abcabc1",
    baseSha: "cafebabe",
    scope: "whole-pr",
    model: "fake",
    round: 4,
  });
  setReviewStatus("rev-unknown", "posted", {
    findings_count: 0,
    cost_status: "unknown",
    cost_note: "provider_did_not_report",
  });
  recordDelivery({
    deliveryId: "d-1",
    event: "pull_request",
    action: "opened",
    repo: REPO,
    prNumber: 8,
    outcome: "skipped",
    reason: "draft",
  });
  recordDelivery({
    deliveryId: "d-2",
    event: "pull_request",
    action: "opened",
    repo: REPO,
    prNumber: 9,
    outcome: "skipped",
    reason: "Rule 3 (trusted author): waiting for a maintainer request.",
  });
}

/** A sandbox for one sample panel. `start()` seeds it and starts `serve`,
 * `stop()` kills the server and hands back what it printed, `close()` also
 * deletes the sandbox folder. Both are safe to call twice, and after a start
 * that failed half way. */
export async function createSamplePanel(prefix: string) {
  const sandbox = await makeTempDir({ prefix });
  const env = sandboxEnv(sandbox);
  // The child gets the sandbox env, and this process needs it too for the
  // in-process seeding to land in the same files.
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) setEnv(name, value);
  }
  let serve: ReturnType<typeof commandSpawn> | undefined;
  let finished:
    | ReturnType<ReturnType<typeof commandSpawn>["output"]>
    | undefined;

  const start = async (): Promise<string> => {
    await mkdir(`${env.CM_REPOS_DIR}/${REPO}`, { recursive: true });
    await writeTextFile(
      `${env.CM_REPOS_DIR}/${REPO}/PR_REVIEW_GUIDE.md`,
      GUIDE,
    );
    await writeUserConfig({ auth: "gh", ai: "none" });
    await openAppDb();
    try {
      await seed();
    } finally {
      await closeAppDb();
    }

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    serve = commandSpawn(runtimeExecPath(), {
      args: runtimeRunArgs("main.ts", [
        "serve",
        `--port=${port}`,
        `--password=${PASSWORD}`,
        "--debug",
      ]),
      cwd: join(import.meta.dirname, ".."),
      env,
      stdout: "piped",
      stderr: "piped",
    });
    // Read the pipes from the start: a server whose output nobody reads stops
    // once the pipe is full. `output()` is not idempotent, so it is called once.
    finished = serve.output();
    finished.catch(() => {});
    await waitForServer(`${base}/login`, 60_000);
    return base;
  };

  /** `serve` only stops on a signal, so it is killed before its output is
   * awaited. */
  const stop = async () => {
    serve?.kill("SIGTERM");
    const output = await finished?.catch(() => undefined);
    if (!output) return undefined;
    return {
      stdout: new TextDecoder().decode(output.stdout),
      stderr: new TextDecoder().decode(output.stderr),
    };
  };

  const close = async (): Promise<void> => {
    await stop();
    await remove(sandbox, { recursive: true }).catch((error: unknown) => {
      console.error(`sample folder not removed: ${sandbox}`, error);
      process.exitCode = 1;
    });
  };

  /** A direct connection to the sandbox database. `openAppDb()` cannot be used
   * here: `serve` owns the pid lock for as long as it runs. */
  function database(): Database {
    const path = env.CM_APP_DB;
    if (!path) throw new Error("the sandbox app.db path is missing");
    return new Database(path);
  }

  function insertRunningJob(): void {
    const db = database();
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO jobs
         (id, type, repo, pr_number, status, args, created_at, started_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
      ).run(
        RUN_JOB,
        "remake",
        REPO,
        null,
        JSON.stringify({
          stages: [
            { name: "Read code", state: "done", detail: "112 files" },
            {
              name: "Read pull requests",
              state: "current",
              detail: "31 of 50",
              percent: 62,
            },
            { name: "Extract facts", state: "pending" },
            { name: "Write the guides", state: "pending" },
          ],
          spent: 0.008,
          estimate: 0.05,
        }),
        now,
        now,
      );
      const samples = [
        ["info", "read code · 112 files"],
        ["dim", "fetch PR 1/36 · download diff"],
        ["ok", "fetch PR 20/36 done · 2 comments · 1 review"],
        ["warn", "fetch PR 35/50 skipped: diff too large"],
        ["error", "ai synth_guide failed · retrying once"],
      ] as const;
      for (let index = 0; index < 45; index++) {
        const sample = samples[index % samples.length]!;
        db.prepare(
          `INSERT INTO job_logs (job_id, seq, at, level, message)
         VALUES (?, ?, ?, ?, ?)`,
        ).run(
          RUN_JOB,
          index + 1,
          new Date(Date.now() - (45 - index) * 1000).toISOString(),
          sample[0],
          `${sample[1]} · line ${index + 1}`,
        );
      }
    } finally {
      db.close();
    }
  }

  return { env, start, stop, close, database, insertRunningJob };
}
