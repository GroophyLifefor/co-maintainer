/** A remote review whose client never answers a tool call fails at the call's
 * 5 minute deadline and frees its slot. The 5 minute timer is made short
 * here. No other timer changes. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { reposDir, writeUserConfig } from "../config.ts";
import { closeRemoteSession } from "../remote/server/sessions.ts";
import { createApp } from "../server/app.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { claimJob, getJob } from "../store/jobs.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  setEnv,
  writeTextFile,
} from "../testing/runtime.ts";
import {
  cancel,
  recoverOrphans,
  resetJobRunnerForTest,
  startWorkerLoop,
  stopWorkerLoop,
} from "./jobs.ts";
import { registerRemoteReviewHandler } from "./remote_review.ts";
import { createRemoteToken } from "./remote_tokens.ts";

const REPO = "Owner/Repo";
const DECLARED = "client-tracker-get-issue";
const SEARCH = "search-non-code";
/** A patch line that makes the fake model call the tool. */
const NEEDS_TOOL = "NEEDS_CLIENT_TOOL";
const SHORT_MS = 1500;
const NAMES_DEADLINE =
  /\b5[ -]?(m\b|min)|\bfive[ -]min|\b300[ -]?s|\b300[,_]?000[ -]?ms/i;
const realSetTimeout = globalThis.setTimeout;

/** Makes a 5 minute timer fire after `ms`. Returns the undo. */
function shortenDeadline(ms: number): () => void {
  const timers = createRequire(import.meta.url)("node:timers") as {
    setTimeout: unknown;
  };
  const globalTimer = globalThis.setTimeout;
  const moduleTimer = timers.setTimeout;
  const signalTimeout = AbortSignal.timeout;
  const shorten = (delay: unknown) =>
    typeof delay === "number" && delay >= 299_000 && delay <= 300_000
      ? ms
      : (delay as number);
  const patched = ((fn: () => void, delay?: number, ...rest: unknown[]) =>
    realSetTimeout(
      fn,
      shorten(delay),
      ...(rest as []),
    )) as unknown as typeof setTimeout;
  globalThis.setTimeout = patched;
  timers.setTimeout = patched;
  AbortSignal.timeout = (delay: number) =>
    signalTimeout.call(AbortSignal, shorten(delay));
  syncBuiltinESMExports();
  return () => {
    globalThis.setTimeout = globalTimer;
    timers.setTimeout = moduleTimer;
    AbortSignal.timeout = signalTimeout;
    syncBuiltinESMExports();
  };
}

/** A model that calls `tool` once for a patch holding `NEEDS_TOOL`, and
 * answers with no finding otherwise. */
function startModel(
  tool: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += String(chunk);
    });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}") as {
        messages?: { role: string }[];
        tools?: { function: { name: string } }[];
      };
      const call =
        raw.includes(NEEDS_TOOL) &&
        body.tools?.some((item) => item.function.name === tool) === true &&
        !body.messages?.some((message) => message.role === "tool");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "fake-1",
          choices: [
            {
              finish_reason: call ? "tool_calls" : "stop",
              message: call
                ? {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: {
                          name: tool,
                          arguments: JSON.stringify({ query: "login" }),
                        },
                      },
                    ],
                  }
                : {
                    role: "assistant",
                    content: JSON.stringify({ findings: [] }),
                  },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 },
        }),
      );
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${address.port}/api/v1/chat/completions`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

type Sync = {
  status: string;
  toolCalls: { callId: string; name: string }[];
  abort: { reason: string; message: string } | null;
};

type Ctx = {
  submit(branch: string, needsTool: boolean): Promise<string>;
  sync(jobId: string, toolResults?: unknown[]): Promise<Sync>;
};

/** A server that runs one job at a time and one remote review per token, so
 * a review that keeps its slot blocks the next one. */
async function withServer(
  tool: string,
  fn: (ctx: Ctx) => Promise<void>,
): Promise<void> {
  const model = await startModel(tool);
  const names = ["CM_OPENROUTER_URL", "CM_FAKE_AI", "CM_REMOTE_BYOK_POLICY"];
  const saved = new Map(names.map((name) => [name, getEnv(name)]));
  const jobs: string[] = [];
  const restore = shortenDeadline(SHORT_MS);
  try {
    await withIsolatedHome(async () => {
      setEnv("CM_OPENROUTER_URL", model.url);
      deleteEnv("CM_FAKE_AI");
      deleteEnv("CM_REMOTE_BYOK_POLICY");
      await openAppDb();
      registerRemoteReviewHandler();
      await writeUserConfig({
        ai: "openrouter",
        token: "server-key",
        lowModel: "fake/model",
        highModel: "fake/model",
        auth: "gh",
        remoteClientToolsPolicy: "on",
        maxConcurrentJobs: 1,
        maxConcurrentRemoteReviewsPerToken: 1,
      });
      activateRepo(REPO, undefined);
      markKnowledgeBuilt(REPO, "abc");
      await mkdirPath(`${reposDir()}/${REPO}`, { recursive: true });
      await writeTextFile(
        `${reposDir()}/${REPO}/PR_REVIEW_GUIDE.md`,
        "# Guide\n",
      );
      const { token } = await createRemoteToken("cli");
      const app = createApp({ password: "pw" });
      const post = (path: string, body: unknown) =>
        app.fetch(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
          }),
        );
      try {
        await fn({
          async submit(branch, needsTool) {
            const line = needsTool ? NEEDS_TOOL : "plain";
            const response = await post("/api/remote/reviews", {
              schemaVersion: 1,
              requestId: crypto.randomUUID(),
              repo: REPO,
              branch,
              toBranch: "main",
              fresh: false,
              revision: {
                title: "Add login",
                description: "",
                baseLabel: "origin/main",
                files: [
                  {
                    path: "src/auth.ts",
                    previousPath: null,
                    status: "added",
                    binary: false,
                    additions: 1,
                    deletions: 0,
                    patch: `@@ -0,0 +1,1 @@\n+// ${line}\n`,
                  },
                ],
              },
              capabilities: {
                tools: [
                  tool === SEARCH
                    ? { name: SEARCH }
                    : {
                        name: tool,
                        description: "Read one issue.",
                        parameters: { type: "object", properties: {} },
                      },
                ],
              },
            });
            assert.equal(response.status, 202);
            const { jobId } = (await response.json()) as { jobId: string };
            jobs.push(jobId);
            return jobId;
          },
          async sync(jobId, toolResults) {
            const response = await post(`/api/remote/reviews/${jobId}/sync`, {
              schemaVersion: 1,
              afterLogSeq: 0,
              toolResults: toolResults ?? [],
            });
            assert.equal(response.status, 200);
            return (await response.json()) as Sync;
          },
        });
      } finally {
        // Ends a review that is still waiting, so a failed test never hangs.
        for (const jobId of jobs) cancel(jobId);
        await stopWorkerLoop();
        await closeAppDb();
      }
    });
  } finally {
    restore();
    await model.close();
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
  }
}

async function until(what: string, ready: () => boolean): Promise<void> {
  const end = Date.now() + 15_000;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => realSetTimeout(resolve, 20));
  }
}

const finished = (jobId: string) => () =>
  !["queued", "running"].includes(getJob(jobId)!.status);

/** Syncs until the server hands over the queued tool call. */
async function takeToolCall(
  ctx: Ctx,
  jobId: string,
): Promise<{ callId: string; name: string }> {
  const end = Date.now() + 10_000;
  for (;;) {
    const [call] = (await ctx.sync(jobId)).toolCalls;
    if (call) return call;
    if (Date.now() > end) throw new Error("no tool call was queued");
    await new Promise((resolve) => realSetTimeout(resolve, 20));
  }
}

function assertTimedOut(jobId: string, tool: string): void {
  const job = getJob(jobId)!;
  assert.equal(job.status, "failed", job.error ?? "");
  assert.ok(job.error?.includes(tool), job.error ?? "no error");
  assert.match(job.error!, NAMES_DEADLINE);
  assert.equal(getReviewByJobId(jobId)?.status, "failed");
}

for (const tool of [DECLARED, SEARCH]) {
  test(`a ${tool} call with no answer fails the review and frees its slot, and a late answer changes nothing`, async () => {
    await withServer(tool, async (ctx) => {
      const silent = await ctx.submit("feature/silent", true);
      startWorkerLoop(50);
      const call = await takeToolCall(ctx, silent);
      assert.equal(call.name, tool);
      const next = await ctx.submit("feature/next", false);

      await until("the unanswered review to end", finished(silent));
      assertTimedOut(silent, tool);
      await until("the next review to run", finished(next));
      assert.equal(getJob(next)!.status, "done", getJob(next)!.error ?? "");

      const before = getJob(silent);
      const late = await ctx.sync(silent, [
        { callId: call.callId, output: "too late" },
      ]);
      assert.equal(late.status, "failed");
      assert.ok(late.abort?.message.includes(tool), late.abort?.message);
      assert.deepEqual(getJob(silent), before);
    });
  });
}

test("a review whose tool call is answered in time finishes", async () => {
  await withServer(DECLARED, async (ctx) => {
    const jobId = await ctx.submit("feature/answered", true);
    startWorkerLoop(50);
    const call = await takeToolCall(ctx, jobId);
    await ctx.sync(jobId, [{ callId: call.callId, output: "issue 7" }]);
    await until("the review to end", finished(jobId));
    assert.equal(getJob(jobId)!.status, "done", getJob(jobId)!.error ?? "");
  });
});

test("a review queued again after a restart and never picked up fails at the deadline", async () => {
  await withServer(DECLARED, async (ctx) => {
    const jobId = await ctx.submit("feature/restart", true);
    // The process that ran it dies: the row stays running and the client's
    // session, which lives in memory, is gone.
    assert.ok(claimJob(jobId));
    closeRemoteSession(jobId);
    resetJobRunnerForTest();
    await recoverOrphans();
    assert.equal(getJob(jobId)!.status, "queued");

    startWorkerLoop(50);
    await until("the recovered review to end", finished(jobId));
    assertTimedOut(jobId, DECLARED);
  });
});
