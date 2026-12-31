/** The sample panel: the real `co-maintainer serve` against a throwaway
 * config, repo directory and app.db seeded with one repository. The dashboard
 * browser smoke and the panel design audits both start it from here, so they
 * see the same data and the same list of pages. */
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openAppDb, closeAppDb, getAppDb } from "../src/store/app_db.ts";
import { writeRepoConfig, writeUserConfig } from "../src/config.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../src/store/repos.ts";
import {
  insertRemoteReview,
  insertReview,
  setReviewStatus,
} from "../src/store/reviews.ts";
import { rememberPullTitle } from "../src/store/pull_titles.ts";
import { insertRemoteToken } from "../src/store/remote_tokens.ts";
import {
  getOrCreatePushSubject,
  insertPushEvent,
  insertPushReview,
  insertWatchIssue,
  setPushEventReview,
} from "../src/store/watch.ts";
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
import { TEST_PKCS1_PEM } from "../src/testing/fixtures/rsa_key.ts";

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
  appendLog("job-fail", "info", "reading the repository");
  appendLog("job-fail", "error", "remake requires a previous init or remake");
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
    findings_count: 3,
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
  seedFindings();
  seedHistory();
  await seedRepoSettings();
}

/** A day with a known cost: how long ago, and what it cost. The last 7 days
 * stay empty apart from today, the smoke's cost chart check needs that. */
const SPEND = [
  [8, 0.05],
  [9, 0.31],
  [11, 0.12],
  [14, 0.42],
  [17, 0.08],
  [20, 0.24],
  [23, 0.17],
  [26, 0.36],
  [29, 0.14],
] as const;

/** Moves a review and its job back in time. */
function backdate(reviewId: string, days: number): void {
  const at = new Date(Date.now() - days * 86_400_000).toISOString();
  const db = getAppDb();
  db.prepare(`UPDATE reviews SET created_at = ? WHERE id = ?`).run(
    at,
    reviewId,
  );
  db.prepare(
    `UPDATE jobs SET created_at = ?
     WHERE id = (SELECT job_id FROM reviews WHERE id = ?)`,
  ).run(at, reviewId);
}

/** The findings of the newest round of pull request 7: several of them, with
 * the shapes a real one has, code in a title, a diagram and references. */
function seedFindings(): void {
  const references = JSON.stringify([
    {
      kind: "rule",
      id: "R1",
      sources: [3, 4, 5, 6].map((pr) => ({
        pr,
        url: `https://github.com/${REPO}/pull/${pr}`,
        mergedAt: "2026-05-04T10:00:00Z",
      })),
    },
    {
      kind: "instruction",
      id: "I2",
      sources: [
        {
          path: "AGENTS.md",
          line: 12,
          url: `https://github.com/${REPO}/blob/main/AGENTS.md#L12`,
        },
      ],
    },
    { kind: "codebase", id: "C1", section: "Caching" },
    { kind: "system", id: "S1" },
  ]);
  const findings = [
    {
      id: "f-cache",
      severity: "P1",
      path: "src/cache.ts",
      line: 18,
      title: "`readEntry()` returns a stale value after `invalidate()`",
      body: [
        "The entry is read before the invalidation is applied.",
        "",
        "```mermaid",
        "flowchart LR",
        "  request --> readEntry --> cache",
        "  invalidate --> cache",
        "```",
        "",
        "Apply the invalidation first, or check `entry.version` when reading.",
      ].join("\n"),
    },
    {
      id: "f-owner",
      severity: "P2",
      path: "src/owners.ts",
      line: 42,
      title: "A missing owner throws instead of showing `unknown`",
      body: "`owner.name` is read without a check.",
    },
    {
      id: "f-test",
      severity: "P3",
      path: "src/cache.test.ts",
      line: 7,
      title: "No test covers an empty list",
      body: "Add one that calls `list()` on a new store.",
    },
  ];
  for (const finding of findings) {
    insertFinding({
      id: finding.id,
      reviewId: "rev-unknown",
      severity: finding.severity,
      path: finding.path,
      lineFrom: finding.line,
      lineTo: finding.line,
      title: finding.title,
      bodyMd: finding.body,
      referencesJson: references,
    });
  }
}

/** Earlier reviews of other pull requests, pushes and a remote review, so the
 * lists and the Usage page have something in every card. */
function seedHistory(): void {
  rememberPullTitle(REPO, 7, "Cache widget lookups", "octocat");
  SPEND.slice(0, 6).forEach(([days, cost], index) => {
    const prNumber = index + 1;
    const id = `rev-past-${prNumber}`;
    rememberPullTitle(REPO, prNumber, `Widget change ${prNumber}`, "octocat");
    insertJob({ id: `job-${id}`, type: "review", repo: REPO, prNumber });
    setJobStatus(`job-${id}`, "done");
    insertReview({
      id,
      repo: REPO,
      prNumber,
      jobId: `job-${id}`,
      headSha: `past00${prNumber}`,
      baseSha: "cafebabe",
      scope: "whole-pr",
      model: "fake",
    });
    setReviewStatus(id, "posted", {
      findings_count: 0,
      ...KNOWN_COST(cost),
      tokens_in: 4000 * prNumber,
      tokens_out: 900,
      duration_ms: 60000,
    });
    backdate(id, days);
  });

  SPEND.slice(6, 8).forEach(([days, cost], index) => {
    const id = `rev-push-${index}`;
    const beforeSha = `b4b4b4${index}`;
    const afterSha = `a9a9a9${index}`;
    insertJob({ id: `job-${id}`, type: "review", repo: REPO });
    setJobStatus(`job-${id}`, "done");
    insertPushReview({
      id,
      subjectId: getOrCreatePushSubject(REPO, "main").id,
      repo: REPO,
      branch: "main",
      jobId: `job-${id}`,
      beforeSha,
      afterSha,
      model: "fake",
    });
    setReviewStatus(id, "posted", { findings_count: 1, ...KNOWN_COST(cost) });
    insertPushEvent({
      repo: REPO,
      afterSha,
      beforeSha,
      ref: "refs/heads/main",
      source: "app",
    });
    setPushEventReview(REPO, afterSha, id, `job-${id}`);
    insertFinding({
      id: `f-push-${index}`,
      reviewId: id,
      severity: "P1",
      path: "src/store.ts",
      lineFrom: 3,
      lineTo: 3,
      title: "`save()` drops the last widget",
      bodyMd: "The loop stops one short.",
    });
    insertWatchIssue({
      repo: REPO,
      issueNumber: 20 + index,
      severity: "P1",
      title: "`save()` drops the last widget",
      bodyMd: "The loop stops one short.",
      path: "src/store.ts",
      lineFrom: 3,
      lineTo: 3,
      anchorText: null,
      reviewId: id,
    });
    backdate(id, days);
  });

  const [remoteDays, remoteCost] = SPEND[8];
  insertRemoteToken("token-ci", "ci-runner", "0".repeat(64));
  insertRemoteReview({
    id: "rev-remote",
    subjectId: "subject-remote",
    repo: REPO,
    branch: "cache",
    tokenId: "token-ci",
    tokenName: "ci-runner",
    jobId: "job-rev-remote",
    scope: "branch",
    model: "fake",
  });
  insertJob({ id: "job-rev-remote", type: "review", repo: REPO });
  setJobStatus("job-rev-remote", "done");
  setReviewStatus("rev-remote", "posted", {
    findings_count: 0,
    ...KNOWN_COST(remoteCost),
  });
  backdate("rev-remote", remoteDays);
}

/** A custom review policy with a rule of each kind, and every other card of
 * the repository's settings set to something. */
async function seedRepoSettings(): Promise<void> {
  updateRepoSettings(REPO, {
    review_policy_json: JSON.stringify({
      rules: [
        { name: "drafts", when: { draft: true }, action: "skip" },
        { name: "release", when: { labels: ["release"] }, action: "skip" },
        {
          name: "forks into main",
          when: { fork: true, targetBranch: ["main"] },
          action: "on-request",
        },
        {
          name: "large changes",
          when: { changedLines: { min: 800 } },
          action: "on-request",
        },
        {
          name: "trusted authors",
          when: { association: ["OWNER", "MEMBER"] },
          action: "review",
        },
      ],
      default: "on-request",
      maxRounds: 5,
    }),
  });
  await writeRepoConfig(REPO, {
    ghConcurrent: 4,
    aiConcurrent: 2,
    remakeCron: "0 3 * * 1",
    reviewMetadata: "all",
    reviewBlocking: "severity",
    reviewReferences: true,
    reviewSystemPrompt: "Ask for a test with every change in `src/cache.ts`.",
    reviewExclude: "^dist/",
    // Not `lowModel`: the smoke sets a free one for the whole server.
    highModel: "sample/review-large",
    maxPrMonths: 12,
    maxCommits: 400,
    maxPullRequestChangeLines: 2000,
    maxComments: 50,
    reviewReadDiffMaxChars: 60000,
    reviewToolResultMaxChars: 20000,
    reviewToolBudgetChars: 200000,
    reviewDiffMaxChars: 240000,
    reviewFilePatchMaxChars: 12000,
    reviewSearchMaxContextLines: 20,
    guideFullEvery: 10,
  });
}

/** What the setup steps of one sample panel share. */
type SamplePanel = {
  sandbox: string;
  env: Record<string, string | undefined>;
  serve?: ReturnType<typeof commandSpawn>;
  finished?: ReturnType<ReturnType<typeof commandSpawn>["output"]>;
};

/** The child gets the sandbox env, and this process needs it too for the
 * in-process seeding to land in the same files. */
function applySandboxEnv(panel: SamplePanel): void {
  for (const [name, value] of Object.entries(panel.env)) {
    if (value !== undefined) setEnv(name, value);
  }
}

async function writeSampleGuide(panel: SamplePanel): Promise<void> {
  const folder = `${panel.env.CM_REPOS_DIR}/${REPO}`;
  await mkdir(folder, { recursive: true });
  await writeTextFile(`${folder}/PR_REVIEW_GUIDE.md`, GUIDE);
}

async function writeSampleConfig(panel: SamplePanel): Promise<void> {
  // A path, not the key itself: the settings page would say "Saved on this
  // server", which the smoke reads as its "Saved" toast.
  const keyPath = join(panel.sandbox, "app-key.pem");
  await writeTextFile(keyPath, TEST_PKCS1_PEM);
  await writeUserConfig({
    auth: "gh",
    ai: "none",
    githubAppId: "1",
    githubAppPrivateKeyPath: keyPath,
    githubWebhookSecret: "sample-webhook-secret",
    extensions: [
      {
        name: "license-check",
        command: "node /opt/license-check.mjs {{details_path}}",
        repos: "*",
        parallelism: false,
        priority: 0,
        failFast: false,
        retryOnFailTimes: 0,
        maxRequestedRetries: 0,
        timeoutSeconds: 600,
      },
    ],
  });
}

async function seedSampleDatabase(_panel: SamplePanel): Promise<void> {
  await openAppDb();
  try {
    await seed();
  } finally {
    await closeAppDb();
  }
}

/** Starts `serve` on the sandbox and answers with its address once it is up. */
async function startServe(panel: SamplePanel): Promise<string> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  panel.serve = commandSpawn(runtimeExecPath(), {
    args: [
      "--import",
      pathToFileURL(join(import.meta.dirname, "ds", "sample_github.mjs")).href,
      ...runtimeRunArgs("main.ts", [
        "serve",
        `--port=${port}`,
        `--password=${PASSWORD}`,
        "--debug",
      ]),
    ],
    cwd: join(import.meta.dirname, ".."),
    env: panel.env,
    stdout: "piped",
    stderr: "piped",
  });
  // Read the pipes from the start: a server whose output nobody reads stops
  // once the pipe is full. `output()` is not idempotent, so it is called once.
  panel.finished = panel.serve.output();
  panel.finished.catch(() => {});
  await waitForServer(`${base}/login`, 60_000);
  return base;
}

async function startPanel(panel: SamplePanel): Promise<string> {
  await writeSampleGuide(panel);
  await writeSampleConfig(panel);
  await seedSampleDatabase(panel);
  return await startServe(panel);
}

/** `serve` only stops on a signal, so it is killed before its output is
 * awaited. */
async function stopPanel(panel: SamplePanel) {
  panel.serve?.kill("SIGTERM");
  const output = await panel.finished?.catch(() => undefined);
  if (!output) return undefined;
  return {
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

async function closePanel(panel: SamplePanel): Promise<void> {
  await stopPanel(panel);
  await remove(panel.sandbox, { recursive: true }).catch((error: unknown) => {
    console.error(`sample folder not removed: ${panel.sandbox}`, error);
    process.exitCode = 1;
  });
}

/** A direct connection to the sandbox database. `openAppDb()` cannot be used
 * here: `serve` owns the pid lock for as long as it runs. */
function openSampleDatabase(panel: SamplePanel): Database {
  const path = panel.env.CM_APP_DB;
  if (!path) throw new Error("the sandbox app.db path is missing");
  return new Database(path);
}

function insertRunningJob(panel: SamplePanel): void {
  const db = openSampleDatabase(panel);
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

/** A sandbox for one sample panel. `start()` seeds it and starts `serve`,
 * `stop()` kills the server and hands back what it printed, `close()` also
 * deletes the sandbox folder. Both are safe to call twice, and after a start
 * that failed half way. */
export async function createSamplePanel(prefix: string) {
  const sandbox = await makeTempDir({ prefix });
  const env = sandboxEnv(sandbox);
  const panel: SamplePanel = { sandbox, env };
  applySandboxEnv(panel);
  return {
    env,
    start: () => startPanel(panel),
    stop: () => stopPanel(panel),
    close: () => closePanel(panel),
    database: () => openSampleDatabase(panel),
    insertRunningJob: () => insertRunningJob(panel),
  };
}
