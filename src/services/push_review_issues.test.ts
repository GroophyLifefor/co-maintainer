/** What a push review does to the watch issues, one tracked issue of each kind
 * and one finding of each kind in a single push: the GitHub calls in order,
 * the rows left behind and the log lines. GitHub is a stand-in `fetch`. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { writeUserConfig } from "../config.ts";
import { isolateTestFile, setEnvFor } from "../testing/locations.ts";
import { mkdirPath, writeTextFile } from "../testing/runtime.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getReview } from "../store/reviews.ts";
import {
  getPushResult,
  insertWatchIssue,
  listWatchIssues,
  updateWatchIssue,
} from "../store/watch.ts";
import { claimAndRun } from "./jobs.ts";
import { queuePush, registerPushReviewHandlers } from "./push_review.ts";

const home = isolateTestFile();

const BEFORE = "1".repeat(40);
const AFTER = "2".repeat(40);
const COMMIT = "3".repeat(40);
const REPO = "acme/widgets";

/** The tracked issues by number: the file each is about. */
const TRACKED = [
  [1, "src/fixed.ts"],
  [2, "src/denied.ts"],
  [3, "src/gone.ts"],
  [4, "src/closed_still.ts"],
  [5, "src/closed_fixed.ts"],
  [6, "src/ignored.ts"],
] as const;

const finding = (path: string, severity: string) => ({
  severity,
  blocking: false,
  path,
  lineFrom: 1,
  lineTo: 1,
  title: `flaw in ${path}`,
  body: `Flaw in ${path}.`,
});

const ANSWER = {
  findings: [
    finding("src/ignored.ts", "P1"),
    finding("src/fixed.ts", "P1"),
    finding("src/gone.ts", "P1"),
    finding("src/closed_still.ts", "P1"),
    finding("src/closed_fixed.ts", "P1"),
    finding("src/new.ts", "P0"),
    finding("src/minor.ts", "P2"),
  ],
  previousFindings: ["closed", "closed", "open", "open", "closed"].map(
    (state, index) => ({ id: `F${index + 1}`, state }),
  ),
};

/** Runs one push review against the stand-in and hands back what it did. */
async function pushReview(createStatus: number) {
  // Under the file's temp home, which is removed after the last test.
  const root = `${home}/push-${createStatus}`;
  const repos = `${root}/repos`;
  const fakes = `${root}/fakes`;
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  const sent: string[] = [];
  let opened = 100;
  const restoreEnv = setEnvFor({
    CM_APP_DB: `${root}/app.db`,
    CM_CONFIG_PATH: `${root}/config.json`,
    CM_FAKE_AI: "1",
    CM_FAKE_AI_DIR: fakes,
    CM_REPOS_DIR: repos,
  });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname.endsWith("/access_tokens")) {
      return Response.json({
        token: "app-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const path = url.pathname.replace(`/repos/${REPO}/`, "");
    const file = url.searchParams.get("path");
    calls.push(`${method} ${path}${file ? ` ${file}` : ""}`);
    if (init?.body) sent.push(`${method} ${path} ${String(init.body)}`);
    if (path.startsWith("contents/")) {
      if (path === "contents/src/gone.ts") {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      return Response.json({
        content: Buffer.from("export const a = 1;\n").toString("base64"),
      });
    }
    if (path === "commits") {
      return file === "src/gone.ts"
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json([{ sha: COMMIT }]);
    }
    if (method === "PATCH" && path === "issues/2") {
      return Response.json({ message: "Forbidden" }, { status: 403 });
    }
    if (method === "POST" && path === "issues") {
      return Response.json({ number: ++opened }, { status: createStatus });
    }
    if (method === "GET" && path.startsWith("issues/")) {
      const closed = path === "issues/4" || path === "issues/5";
      return Response.json({ state: closed ? "closed" : "open" });
    }
    return Response.json({ id: 1 });
  }) as typeof fetch;
  try {
    await mkdirPath(fakes, { recursive: true });
    await openAppDb();
    await writeTextFile(`${fakes}/review_push.txt`, JSON.stringify(ANSWER));
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    await writeUserConfig({
      ai: "openrouter",
      token: "key",
      lowModel: "fake/model",
      highModel: "fake/model",
      githubAppId: "1",
      githubAppPrivateKey: privateKey,
    });
    activateRepo(REPO, 1);
    markKnowledgeBuilt(REPO, "abc");
    await mkdirPath(`${repos}/${REPO}`, { recursive: true });
    await writeTextFile(`${repos}/${REPO}/PR_REVIEW_GUIDE.md`, "# Guide\n");
    for (const [issueNumber, path] of TRACKED) {
      const issue = insertWatchIssue({
        repo: REPO,
        issueNumber,
        severity: "P1",
        title: `Flaw in ${path}.`,
        bodyMd: `Flaw in ${path}.`,
        path,
        lineFrom: 1,
        lineTo: 1,
        // Not in the file any more, so the push counts as touching it.
        anchorText: null,
        reviewId: "r-0",
      });
      if (issueNumber === 4 || issueNumber === 5) {
        updateWatchIssue(issue.id, {
          state: "closed_by_user",
          closed_check: "pending",
        });
      }
      if (issueNumber === 6) {
        updateWatchIssue(issue.id, { state: "ignored" });
      }
    }
    const queued = queuePush({
      repo: REPO,
      before: BEFORE,
      after: AFTER,
      ref: "refs/heads/main",
      source: "ci",
      revision: {
        title: "",
        description: "",
        baseLabel: "main",
        producer: "remote",
        // Every tracked file and every file with a finding is in the diff.
        files: [
          ...new Set([
            ...TRACKED.map(([, path]) => path),
            "src/new.ts",
            "src/minor.ts",
          ]),
        ].map((path) => ({
          path,
          previousPath: null,
          status: path === "src/gone.ts" ? "removed" : "modified",
          binary: false,
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-export const a = 0;\n+export const a = 1;",
        })),
      },
    });
    if (queued.kind !== "enqueued") throw new Error(queued.kind);
    registerPushReviewHandlers();
    assert.ok(await claimAndRun(), "the push review never ran");
    return {
      calls,
      sent,
      status: getReview(queued.reviewId)?.status,
      result: getPushResult(queued.reviewId) as
        | { issues: unknown; findings: { path: string }[] }
        | undefined,
      rows: listWatchIssues(REPO).map(
        (row) =>
          `${row.issue_number} ${row.path} ${row.state} ${row.closed_check} ${row.last_check}`,
      ),
      logs: getAppDb()
        .prepare<{ message: string }>(
          "SELECT message FROM job_logs WHERE message LIKE 'opened issue%' ORDER BY rowid",
        )
        .all()
        .map((line) => line.message),
    };
  } finally {
    // Shared process state first, so a failing close cannot leave it changed.
    globalThis.fetch = realFetch;
    restoreEnv();
    await closeAppDb();
  }
}

const RANGE = "1111111..2222222";

const CHECKED_ROWS = [
  `1 src/fixed.ts closed_by_us null fixed in ${RANGE}`,
  `2 src/denied.ts open null fixed in ${RANGE}`,
  `3 src/gone.ts open null still found by ${RANGE}`,
  `4 src/closed_still.ts closed_by_user still_found still found by ${RANGE}`,
  `5 src/closed_fixed.ts closed_by_user fixed fixed in ${RANGE}`,
  "6 src/ignored.ts ignored null null",
];

const CHECK_CALLS = [
  "GET commits src/fixed.ts",
  "POST issues/1/comments",
  "PATCH issues/1",
  "GET commits src/denied.ts",
  "POST issues/2/comments",
  "PATCH issues/2",
  "POST issues/2/comments",
  "GET commits src/gone.ts",
  "POST issues/3/comments",
  "POST issues/4/comments",
];

const OPEN_CALLS = ["POST labels", "POST labels", "POST issues"];

const comment = (issue: number, body: string) =>
  `POST issues/${issue}/comments ${JSON.stringify({ body })}`;

const CLOSE = JSON.stringify({ state: "closed", state_reason: "completed" });

const FIXED = `change in 3333333: changed, no longer found by the review of ${RANGE}. Closing.`;

const CHECK_BODIES = [
  comment(1, FIXED),
  `PATCH issues/1 ${CLOSE}`,
  comment(2, FIXED),
  `PATCH issues/2 ${CLOSE}`,
  comment(
    2,
    "I tried to close this issue, but I do not have permission to close issues in this repository.",
  ),
  comment(
    3,
    `change in 2222222: changed, still found by the review of ${RANGE}`,
  ),
  comment(
    4,
    `This issue was closed, but the review of push ${RANGE} still finds the problem. If there is something I should know, please leave it as a comment.`,
  ),
];

const label = (name: string, color: string) =>
  `POST labels ${JSON.stringify({ name, color, description: "co-maintainer commit watch" })}`;

/** What opening one issue sends. The finding id differs from run to run. */
const openBodies = (path: string, severity: string, color: string) => [
  label("co-maintainer", "1f883d"),
  label(`cm-${severity}`, color),
  `POST issues ${JSON.stringify({
    title: `[${severity}] Flaw in ${path}.`,
    body: [
      `Flaw in ${path}.`,
      "",
      `**Where:** https://github.com/${REPO}/blob/${AFTER}/${path}#L1`,
      `**Push:** \`${RANGE}\` on \`main\``,
      "",
      "Feel free to ask questions here if you need more detail.",
      "",
      "Opened by co-maintainer commit watch review.",
      "<!-- co-maintainer:finding ID -->",
    ].join("\n"),
    labels: ["co-maintainer", `cm-${severity}`],
  })}`,
];

const withoutIds = (sent: string[]) =>
  sent.map((body) => body.replace(/finding [0-9a-f-]{36}/, "finding ID"));

/** The calls after the tracked issues were read. */
const applied = (calls: string[]) =>
  calls.slice(calls.indexOf("GET commits src/fixed.ts"));

test("a push review checks every tracked issue, then places every finding", async () => {
  const done = await pushReview(201);
  assert.equal(done.status, "done");
  assert.deepEqual(applied(done.calls), [
    ...CHECK_CALLS,
    ...OPEN_CALLS,
    ...OPEN_CALLS,
    ...OPEN_CALLS,
  ]);
  assert.deepEqual(withoutIds(done.sent), [
    ...CHECK_BODIES,
    ...openBodies("src/new.ts", "P0", "b60205"),
    ...openBodies("src/closed_fixed.ts", "P1", "d93f0b"),
    ...openBodies("src/fixed.ts", "P1", "d93f0b"),
  ]);
  assert.deepEqual(done.rows, [
    ...CHECKED_ROWS,
    "101 src/new.ts open null null",
    "102 src/closed_fixed.ts open null null",
    "103 src/fixed.ts open null null",
  ]);
  assert.deepEqual(done.result?.issues, {
    opened: [101, 102, 103],
    stillFound: [3],
    closed: [1],
    closeDenied: [2],
    closedStillFound: [4],
  });
  assert.deepEqual(done.result?.findings.map((found) => found.path).sort(), [
    "src/closed_fixed.ts",
    "src/closed_still.ts",
    "src/fixed.ts",
    "src/gone.ts",
    "src/minor.ts",
    "src/new.ts",
  ]);
  assert.deepEqual(done.logs, [
    "opened issue #101 for a P0 finding",
    "opened issue #102 for a P1 finding",
    "opened issue #103 for a P1 finding",
  ]);
});

test("an issue GitHub refuses to open fails the review and keeps the checked rows", async () => {
  const done = await pushReview(422);
  assert.equal(done.status, "failed");
  assert.deepEqual(applied(done.calls), [...CHECK_CALLS, ...OPEN_CALLS]);
  assert.deepEqual(done.rows, CHECKED_ROWS);
  assert.deepEqual(done.logs, []);
});
