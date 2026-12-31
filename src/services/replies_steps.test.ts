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

async function run(scenario: Scenario): Promise<Json> {
  const events: unknown[] = [];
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
  const requestId = result.request.id;
  const marker = `<!-- co-maintainer:reply:${requestId} -->`;
  getAppDb()
    .prepare(
      `UPDATE reply_requests SET answer_md = ?, status = ?,
       posted_comment_id = ? WHERE id = ?`,
    )
    .run(
      scenario.saved ?? null,
      scenario.posted ? "posted" : "queued",
      null,
      requestId,
    );
  // Every status the request is set to, in order with the GitHub calls.
  const status = () =>
    getAppDb()
      .prepare<{ status: string }>(
        `SELECT status FROM reply_requests WHERE id = ?`,
      )
      .get(requestId)!.status;
  const findingState = () =>
    listFindingsForPr(REPO, 1).map(
      (row) => `${row.state}/${row.close_reason ?? ""}`,
    );

  let findingId = "";
  if (scenario.finding !== "none") {
    insertReview({
      id: "review-1",
      repo: REPO,
      prNumber: 1,
      jobId: result.request.job_id!,
      headSha: "head1",
      baseSha: "base1",
      scope: "full",
      model: "fake",
    });
    setReviewStatus("review-1", "posted", { posted_review_id: "500" });
    findingId = "finding-0001";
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
  }

  const stop = new AbortController();
  if (scenario.stop === "before") stop.abort();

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
        if (scenario.approveError && status() === "posted") {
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
        status: status(),
        findings: findingState(),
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

  const ai: AiProvider = {
    supportsTools: scenario.noTools ? false : undefined,
    complete: (request) => {
      events.push({ AI: request, status: status() });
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

  const stored = getJob(result.request.job_id!)!;
  const job =
    scenario.args === undefined ? stored : { ...stored, args: scenario.args };
  let error: string | undefined;
  try {
    await runReplyJob(
      job,
      (level, message) => events.push(`${level}: ${message}`),
      github,
      ai,
      stop.signal,
    );
  } catch (thrown) {
    error = (thrown as Error).message;
  }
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
    findings: findingState(),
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
