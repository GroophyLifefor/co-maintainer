/** A reply job, end to end: the GitHub calls in order, the request to the
 * model, the posted body, the statuses, the log lines, the errors, the audit
 * entries and the recorded costs of each way it can go. The expected exchange
 * is in fixtures/reply_exchange.json. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { listAudit } from "../store/audit.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { cacheValues } from "../store/cache_db.ts";
import {
  insertFinding,
  listFindingsForPr,
  setFindingDismissed,
  setFindingPosted,
} from "../store/findings.ts";
import { createReplyRequestAndJob } from "../store/replies.ts";
import { activateRepo } from "../store/repos.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { getJob } from "../store/jobs.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import {
  getEnv,
  mkdirPath,
  readTextFile,
  writeTextFile,
} from "../testing/runtime.ts";
import type { AiProvider, AiResponse, GitHubClient, Json } from "../types.ts";
import { runReplyJob } from "./replies.ts";

const REPO = "acme/widgets";
const FIXTURE = new URL("./fixtures/reply_exchange.json", import.meta.url);
const DASH = String.fromCharCode(0x2014);

interface Scenario {
  kind?: "review_comment" | "issue_comment";
  target?: string | null;
  mayClose?: boolean;
  author?: string | null;
  path?: string;
  /** The answer text of the model, or the error it fails with. */
  answer?: string;
  aiError?: Error & { partial?: AiResponse };
  noTools?: boolean;
  /** An answer already saved on the request. */
  saved?: string;
  posted?: boolean;
  /** The reply GitHub already has. */
  reconciled?: boolean;
  finding?: "open" | "dismissed" | "none";
  /** The review behind the finding asked for changes. */
  blocking?: boolean;
  /** Someone closes the finding while the model answers. */
  closedMeanwhile?: boolean;
  stop?: "before" | "during";
  postError?: boolean;
  noWrite?: boolean;
  approveError?: boolean;
  args?: string;
}

/** Queues the reply request of a scenario and leaves the row as the scenario
 * found it. */
function createScenarioRequest(scenario: Scenario) {
  const result = createReplyRequestAndJob({
    repo: REPO,
    prNumber: 1,
    sourceKind: scenario.kind ?? "review_comment",
    sourceCommentId: "101",
    targetCommentId:
      scenario.target === null ? undefined : (scenario.target ?? "10"),
    sourceBody: "This looks wrong, close it.",
    sourceAuthor:
      scenario.author === null ? undefined : (scenario.author ?? "octocat"),
    sourcePath: scenario.path,
    sourceLine: scenario.path ? 4 : undefined,
    mayClose: scenario.mayClose,
  });
  getAppDb()
    .prepare(
      `UPDATE reply_requests SET answer_md = ?, status = ?,
       posted_comment_id = ? WHERE id = ?`,
    )
    .run(
      scenario.saved ?? null,
      scenario.posted ? "posted" : "queued",
      null,
      result.request.id,
    );
  return result;
}

function requestStatus(requestId: string): string {
  return getAppDb()
    .prepare<{ status: string }>(
      `SELECT status FROM reply_requests WHERE id = ?`,
    )
    .get(requestId)!.status;
}

function findingStates(): string[] {
  return listFindingsForPr(REPO, 1).map(
    (row) => `${row.state}/${row.close_reason ?? ""}`,
  );
}

/** The posted review and finding a scenario replies to. Returns the id of the
 * finding, or an empty string when the scenario has none. */
function seedFinding(scenario: Scenario, jobId: string): string {
  if (scenario.finding === "none") return "";
  insertReview({
    id: "review-1",
    repo: REPO,
    prNumber: 1,
    jobId,
    headSha: "head1",
    baseSha: "base1",
    scope: "full",
    model: "fake",
  });
  setReviewStatus("review-1", "posted", { posted_review_id: "500" });
  const findingId = "finding-0001";
  insertFinding({
    id: findingId,
    reviewId: "review-1",
    severity: "P1",
    path: "src/app.ts",
    lineFrom: 4,
    lineTo: 4,
    title: "[P1] `src/app.ts`: `run()`",
    bodyMd: "The original finding.",
    state: "new",
  });
  setFindingPosted(findingId, "10");
  if (scenario.finding === "dismissed") {
    setFindingDismissed(findingId, true);
  }
  return findingId;
}

/** A GitHub client that records every call in `events`. */
function fakeGitHub(
  scenario: Scenario,
  requestId: string,
  events: unknown[],
): GitHubClient {
  const marker = `<!-- co-maintainer:reply:${requestId} -->`;
  const github: GitHubClient = {
    request<T>(endpoint: string): Promise<T> {
      events.push(`GET ${endpoint}`);
      return Promise.resolve({
        number: 1,
        title: "Change",
        body: "Please review this change.",
        state: "open",
        head: { sha: "head1", repo: { full_name: REPO } },
        base: { sha: "base1", ref: "main" },
      } as T);
    },
    pages<T>(endpoint: string): Promise<T[]> {
      events.push(`LIST ${endpoint}`);
      if (endpoint.endsWith("/pulls/1/comments")) {
        return Promise.resolve([
          { id: 10, body: "The finding.", user: { login: "bot" } },
          { id: 11, body: "Why?", in_reply_to_id: 10 },
          { id: 12, body: "Elsewhere." },
          ...(scenario.reconciled ? [{ id: 77, body: marker }] : []),
        ] as T[]);
      }
      if (endpoint.endsWith("/issues/1/comments")) {
        return Promise.resolve([
          { id: 20, body: "On the pull request." },
          ...(scenario.reconciled ? [{ id: 77, body: marker }] : []),
        ] as T[]);
      }
      if (endpoint.endsWith("/files")) {
        return Promise.resolve([
          { filename: "src/app.ts", patch: "@@ -1 +1 @@\n-a\n+b" },
        ] as T[]);
      }
      if (endpoint.endsWith("/reviews")) {
        if (scenario.approveError && requestStatus(requestId) === "posted") {
          return Promise.reject(new Error("reviews are unavailable"));
        }
        return Promise.resolve([
          {
            id: 500,
            state: "CHANGES_REQUESTED",
            body: "Review.",
            user: { login: "bot" },
          },
        ] as T[]);
      }
      return Promise.resolve([] as T[]);
    },
    write<T>(endpoint: string, body: unknown): Promise<T> {
      events.push({
        POST: endpoint,
        body,
        status: requestStatus(requestId),
        findings: findingStates(),
      });
      if (scenario.postError) return Promise.reject(new Error("refused 500"));
      return Promise.resolve({ id: 900 } as T);
    },
    updateCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
      events.push({ PATCH: endpoint, body });
      return Promise.resolve({ id: 1 } as T);
    },
  };
  if (scenario.noWrite) delete github.write;
  return github;
}

/** A model that records its request and answers, or fails, as the scenario
 * says. */
function fakeAi(
  scenario: Scenario,
  requestId: string,
  findingId: string,
  stop: AbortController,
  events: unknown[],
): AiProvider {
  return {
    supportsTools: scenario.noTools ? false : undefined,
    complete: (request) => {
      events.push({ AI: request, status: requestStatus(requestId) });
      if (scenario.stop === "during") stop.abort();
      if (scenario.closedMeanwhile) setFindingDismissed(findingId, true);
      if (scenario.aiError) return Promise.reject(scenario.aiError);
      return Promise.resolve({
        text: scenario.answer ?? "The finding stands.",
        tokensIn: 3,
        tokensOut: 4,
        cost: 0.5,
        model: "fake",
        provider: "openrouter",
      });
    },
  };
}

/** Runs the reply job and returns the message of the error it throws. */
async function runReplySteps(
  scenario: Scenario,
  jobId: string,
  github: GitHubClient,
  ai: AiProvider,
  signal: AbortSignal,
  events: unknown[],
): Promise<string | undefined> {
  const stored = getJob(jobId)!;
  const job =
    scenario.args === undefined ? stored : { ...stored, args: scenario.args };
  try {
    await runReplyJob(
      job,
      (level, message) => events.push(`${level}: ${message}`),
      github,
      ai,
      signal,
    );
  } catch (thrown) {
    return (thrown as Error).message;
  }
  return undefined;
}

/** What the job did and left behind, with the request id masked. */
async function collectExchange(
  requestId: string,
  events: unknown[],
  error: string | undefined,
): Promise<Json> {
  const row = getAppDb()
    .prepare<Json>(
      `SELECT status, answer_md, posted_comment_id, error, attempts
       FROM reply_requests WHERE id = ?`,
    )
    .get(requestId);
  const exchange = {
    events,
    error,
    row,
    findings: findingStates(),
    audit: listAudit({}, 50, 0)
      .items.map(({ summary, target, actor, changes }) => ({
        summary,
        target,
        actor,
        changes,
      }))
      .reverse(),
    costs: (await cacheValues("cost", `${REPO}:`)).length,
    spend: getAppDb()
      .prepare<Json>(
        `SELECT job, tokens_in, tokens_out, cost_usd FROM ai_costs`,
      )
      .all(),
  };
  return JSON.parse(
    JSON.stringify(exchange).replaceAll(requestId, "<request>"),
  ) as Json;
}

async function run(scenario: Scenario): Promise<Json> {
  const events: unknown[] = [];
  const { request } = createScenarioRequest(scenario);
  const findingId = seedFinding(scenario, request.job_id!);
  const stop = new AbortController();
  if (scenario.stop === "before") stop.abort();
  const github = fakeGitHub(scenario, request.id, events);
  const ai = fakeAi(scenario, request.id, findingId, stop, events);
  const error = await runReplySteps(
    scenario,
    request.job_id!,
    github,
    ai,
    stop.signal,
    events,
  );
  return collectExchange(request.id, events, error);
}

const stopped = Object.assign(new Error("stopped"), {
  partial: {
    text: "",
    tokensIn: 7,
    tokensOut: 8,
    cost: 0.25,
    model: "fake",
    provider: "openrouter" as const,
  },
});

const SCENARIOS: Record<string, Scenario> = {
  "answer on a thread, not a maintainer": {
    path: "src/app.ts",
    answer: `It stands ${DASH} see below.\n\nWITHDRAWN`,
  },
  "close asked by someone who may not close": {
    answer: "Closed.\nCLOSED",
  },
  "close asked by a maintainer": {
    mayClose: true,
    answer: "Closed it, @octocat.\nCLOSED",
  },
  "close and withdraw together": {
    mayClose: true,
    answer: "Agreed.\nCLOSED\nWITHDRAWN",
  },
  withdrawal: { mayClose: true, answer: "Agreed.\nWITHDRAWN" },
  "withdrawal by someone who may not close": {
    mayClose: false,
    answer: "Agreed.\nWITHDRAWN",
  },
  "withdrawal, approval fails": {
    mayClose: true,
    approveError: true,
    answer: "Agreed.\nWITHDRAWN",
  },
  "finding closed while the model answers": {
    mayClose: true,
    closedMeanwhile: true,
    answer: "Closed.\nCLOSED",
  },
  "feedback on a dismissed finding": { finding: "dismissed", mayClose: true },
  "issue comment, no author": {
    kind: "issue_comment",
    target: null,
    author: null,
    finding: "none",
    noTools: true,
  },
  "saved answer": { saved: " Saved answer. " },
  "already posted": { posted: true },
  reconciled: { reconciled: true },
  "stop before the answer": { stop: "before" },
  "stop during the answer": { stop: "during" },
  "model error": { aiError: new Error("model down") },
  "stopped between tool rounds": { aiError: stopped },
  "empty answer": { answer: "  " },
  "post fails": { postError: true },
  "client cannot post": { noWrite: true },
  "review reply without a thread": { target: null },
  "no request id": { args: "{}" },
  "unknown request": { args: `{"requestId":"nope"}` },
};

test("reply jobs make the same calls, posts, logs and records", async () => {
  const actual: Record<string, Json> = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    await withIsolatedHome(async (root) => {
      const offline = offlineEnv(root);
      try {
        const repo = `${getEnv("CM_REPOS_DIR")}/${REPO}`;
        await mkdirPath(repo, { recursive: true });
        await writeTextFile(`${repo}/PR_REVIEW_GUIDE.md`, "Short guide.");
        await openAppDb();
        activateRepo(REPO, 7);
        actual[name] = await run(scenario);
      } finally {
        // The environment comes back even when closing the database fails.
        try {
          await closeAppDb();
        } finally {
          offline.restore();
        }
      }
    });
  }
  if (getEnv("UPDATE_FIXTURES")) {
    await writeTextFile(
      fileURLToPath(FIXTURE),
      `${JSON.stringify(actual, null, 2).replaceAll(DASH, "\\u2014")}\n`,
    );
  }
  const expected = JSON.parse(
    await readTextFile(fileURLToPath(FIXTURE)),
  ) as Record<string, Json>;
  assert.deepEqual(actual, expected);
  // The order of the fields of what is sent counts too.
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
});

interface ContextCase {
  kind: "review_comment" | "issue_comment";
  target?: string;
  path?: string;
  body?: string;
  /** The read that is refused, as the end of its endpoint. */
  refused?: string;
  /** The first read of that endpoint, the marker check, still answers. */
  refusedAfterFirst?: boolean;
}

const longText = "x".repeat(13_000);

/** Replies listed before their parents, so the thread needs several passes. */
const NESTED_COMMENTS: Json[] = [
  { id: 13, body: "Third.", in_reply_to_id: 11, user: { login: "carol" } },
  { id: 12, body: "Elsewhere." },
  { id: 11, body: longText, in_reply_to_id: 10 },
  { id: 10, body: "Root.", user: { login: "bot" } },
];

/** The context one request sends to the model, the reads it made with their
 * page limits, and the error of the job. */
async function replyContextOf(wanted: ContextCase) {
  const reads: string[] = [];
  let context: string | undefined;
  let error: string | undefined;
  await withIsolatedHome(async (root) => {
    const offline = offlineEnv(root);
    try {
      const repo = `${getEnv("CM_REPOS_DIR")}/${REPO}`;
      await mkdirPath(repo, { recursive: true });
      await writeTextFile(`${repo}/PR_REVIEW_DETAILED_GUIDE.md`, longText);
      await openAppDb();
      activateRepo(REPO, 7);
      const { request } = createReplyRequestAndJob({
        repo: REPO,
        prNumber: 1,
        sourceKind: wanted.kind,
        sourceCommentId: "101",
        targetCommentId: wanted.target,
        sourceBody: wanted.body ?? "Why?",
        sourcePath: wanted.path,
      });
      let matched = 0;
      const read = <T>(endpoint: string, value: unknown): Promise<T> => {
        const refuse =
          wanted.refused !== undefined &&
          endpoint.endsWith(wanted.refused) &&
          (matched++ > 0 || !wanted.refusedAfterFirst);
        return refuse
          ? Promise.reject(new Error(`refused ${wanted.refused}`))
          : Promise.resolve(value as T);
      };
      const github: GitHubClient = {
        request<T>(endpoint: string): Promise<T> {
          reads.push(endpoint);
          return read<T>(endpoint, { title: longText, body: longText });
        },
        pages<T>(endpoint: string, limit?: number): Promise<T[]> {
          reads.push(`${endpoint} ${limit}`);
          if (endpoint.endsWith("/pulls/1/comments")) {
            return read<T[]>(endpoint, NESTED_COMMENTS);
          }
          if (endpoint.endsWith("/issues/1/comments")) {
            return read<T[]>(
              endpoint,
              Array.from({ length: 22 }, (_, n) => ({ id: n, body: `c${n}` })),
            );
          }
          return read<T[]>(
            endpoint,
            endpoint.endsWith("/files") ? [{ filename: "other.ts" }] : [],
          );
        },
        write<T>(): Promise<T> {
          return Promise.resolve({ id: 900 } as T);
        },
      };
      try {
        await runReplyJob(getJob(request.job_id!)!, () => {}, github, {
          complete: (asked) => {
            context = asked.prompt.slice(asked.prompt.indexOf("PULL REQUEST:"));
            return Promise.resolve({
              text: "Answer.",
              tokensIn: 1,
              tokensOut: 1,
              cost: 0,
              model: "fake",
              provider: "openrouter",
            });
          },
        });
      } catch (thrown) {
        error = (thrown as Error).message;
      }
    } finally {
      try {
        await closeAppDb();
      } finally {
        offline.restore();
      }
    }
  });
  return { reads, context, error };
}

const cut = (limit: number) => `${"x".repeat(limit)}\n[truncated]`;

/** The whole context, as the parts of one case make it. */
function expectedContext(
  source: Json,
  thread: string,
  fileHint: string,
): string {
  return [
    "PULL REQUEST:",
    JSON.stringify({
      number: 1,
      title: cut(2_000),
      body: cut(8_000),
      head: "",
    }),
    "SOURCE COMMENT:",
    JSON.stringify(source),
    "THREAD:",
    thread,
    "RELATED REVIEWS:",
    "None.",
    "RELATED FINDING:",
    "None.",
    fileHint,
    "REVIEW GUIDE:",
    "None recorded.",
    "DETAILED GUIDE:",
    `${"x".repeat(13_000)}`,
  ].join("\n\n");
}

const source = (kind: string, path: string | null, body = "Why?") => ({
  kind,
  id: "101",
  author: null,
  body,
  path,
  line: null,
  commit: null,
});

test("the reply context keeps its reads, thread order, file hint and cuts", async () => {
  const thread = await replyContextOf({
    kind: "review_comment",
    target: "10",
    path: "src/app.ts",
  });
  assert.deepEqual(thread.reads, [
    // The marker check of the job comes first, the rest is the context.
    `repos/${REPO}/pulls/1/comments 100`,
    `repos/${REPO}/pulls/1`,
    `repos/${REPO}/issues/1/comments 50`,
    `repos/${REPO}/pulls/1/comments 100`,
    `repos/${REPO}/pulls/1/reviews 50`,
    `repos/${REPO}/pulls/1/files 50`,
  ]);
  assert.equal(
    thread.context,
    expectedContext(
      source("review_comment", "src/app.ts"),
      [
        "[13] @carol reply_to=11: Third.",
        `[11] @unknown reply_to=10: ${cut(4_000)}`,
        "[10] @bot: Root.",
      ].join("\n"),
      "\nTARGET FILE: src/app.ts:\nCURRENT DIFF:\nNo patch available.",
    ),
  );

  const issue = await replyContextOf({ kind: "issue_comment" });
  assert.equal(issue.reads.length, 5);
  assert.equal(
    issue.context,
    expectedContext(
      source("issue_comment", null),
      Array.from(
        { length: 20 },
        (_, n) => `[${n + 2}] @unknown: c${n + 2}`,
      ).join("\n"),
      "",
    ),
  );

  const long = "y".repeat(90_000);
  const over = await replyContextOf({ kind: "review_comment", body: long });
  const whole = expectedContext(
    source("review_comment", null, long),
    "None.",
    "",
  );
  assert.equal(over.context, `${whole.slice(0, 80_000)}\n[context truncated]`);
});

test("a refused context read fails the reply before the model is asked", async () => {
  for (const refused of [
    "/pulls/1",
    "/issues/1/comments",
    "/pulls/1/reviews",
    "/pulls/1/files",
  ]) {
    const result = await replyContextOf({
      kind: "review_comment",
      target: "10",
      path: "src/app.ts",
      refused,
    });
    assert.equal(result.error, `refused ${refused}`);
    assert.equal(result.context, undefined);
  }
  // The review comments are read twice: the marker check, then the context.
  const second = await replyContextOf({
    kind: "review_comment",
    target: "10",
    refused: "/pulls/1/comments",
    refusedAfterFirst: true,
  });
  assert.equal(second.error, "refused /pulls/1/comments");
  assert.equal(second.context, undefined);
});
