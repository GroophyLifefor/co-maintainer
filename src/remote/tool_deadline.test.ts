/** Every tool call queued for a remote client has a deadline of 5 minutes.
 * The 5 minute timer is made short here. No other timer changes. */
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { isolateTestFile } from "../testing/locations.ts";
import {
  applyToolResults,
  clearRemoteToolBridge,
  drainPendingToolCalls,
  queueToolCall,
} from "./tool_bridge.ts";

// The bridge reads the server's config. Keep it in a temp home.
isolateTestFile();

const SHORT_MS = 400;
const TOOL = "client-tracker-get-issue";
const NAMES_DEADLINE =
  /\b5[ -]?(m\b|min)|\bfive[ -]min|\b300[ -]?s|\b300[,_]?000[ -]?ms/i;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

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

type Outcome = { output?: string; error?: string };

/** Records how a call ends, so a test can look at it at any moment. */
function watch(call: Promise<string>): {
  done: Promise<Outcome>;
  now: () => Outcome | undefined;
} {
  let seen: Outcome | undefined;
  const done = call.then(
    (output) => (seen = { output }),
    (error: unknown) =>
      (seen = {
        error: error instanceof Error ? error.message : String(error),
      }),
  );
  return { done, now: () => seen };
}

/** The outcome, or a failure when the call is still waiting after `ms`. */
async function ended(done: Promise<Outcome>, ms = 5000): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      done,
      new Promise<never>((_, reject) => {
        timer = realSetTimeout(
          () => reject(new Error("the tool call is still waiting")),
          ms,
        );
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}

async function withShortDeadline(
  jobId: string,
  fn: (signal: AbortSignal, controller: AbortController) => Promise<void>,
): Promise<void> {
  const restore = shortenDeadline(SHORT_MS);
  const controller = new AbortController();
  try {
    await fn(controller.signal, controller);
  } finally {
    clearRemoteToolBridge(jobId);
    restore();
  }
}

test("a call nobody answers rejects at the deadline, naming the tool and the deadline", async () => {
  await withShortDeadline("job-silent", async (signal) => {
    const call = watch(queueToolCall("job-silent", signal, TOOL, {}));
    const outcome = await ended(call.done);
    assert.equal(outcome.output, undefined);
    assert.ok(outcome.error?.includes(TOOL), outcome.error);
    assert.match(outcome.error!, NAMES_DEADLINE);
  });
});

test("each call has its own deadline", async () => {
  await withShortDeadline("job-two", async (signal) => {
    const first = watch(queueToolCall("job-two", signal, TOOL, {}));
    await new Promise((resolve) => realSetTimeout(resolve, SHORT_MS / 2));
    const second = watch(
      queueToolCall("job-two", signal, "search-non-code", {}),
    );
    assert.ok((await ended(first.done)).error?.includes(TOOL));
    assert.equal(second.now(), undefined, "the second call ended too early");
    assert.ok((await ended(second.done)).error?.includes("search-non-code"));
  });
});

test("an answer in time is returned", async () => {
  await withShortDeadline("job-answered", async (signal) => {
    const call = watch(queueToolCall("job-answered", signal, TOOL, {}));
    const [queued] = drainPendingToolCalls("job-answered");
    applyToolResults("job-answered", [
      { callId: queued!.callId, output: "issue 7" },
    ]);
    assert.deepEqual(await ended(call.done), { output: "issue 7" });
  });
});

test("an answer after the deadline is ignored", async () => {
  await withShortDeadline("job-late", async (signal) => {
    const call = watch(queueToolCall("job-late", signal, TOOL, {}));
    const [queued] = drainPendingToolCalls("job-late");
    const outcome = await ended(call.done);
    assert.ok(outcome.error?.includes(TOOL), outcome.error);
    assert.doesNotThrow(() =>
      applyToolResults("job-late", [
        { callId: queued!.callId, output: "too late" },
      ]),
    );
    assert.deepEqual(call.now(), outcome);
  });
});

test("an abort still ends a waiting call at once", async () => {
  await withShortDeadline("job-aborted", async (signal, controller) => {
    const call = watch(queueToolCall("job-aborted", signal, TOOL, {}));
    controller.abort();
    assert.deepEqual(await ended(call.done, SHORT_MS / 2), {
      error: "aborted",
    });
  });
});
