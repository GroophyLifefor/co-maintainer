/** A secondary rate limit through the `gh` CLI is waited out and tried
 * again, while the primary bucket still has requests left. */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { GhClient, setGhRunner } from "./gh.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { CommandOutput } from "../util/runtime.ts";

isolateTestFile();

/** Every wait is recorded and ends at once, whichever sleep asked for it. */
const realSetTimeout = globalThis.setTimeout;
let waits: number[] = [];

beforeEach(() => {
  waits = [];
  globalThis.setTimeout = ((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== undefined && ms > 0) waits.push(ms);
    return realSetTimeout(fn, 0, ...args);
  }) as typeof setTimeout;
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  setGhRunner(undefined);
});

type Answer = {
  status: number;
  body: string;
  retryAfter?: number;
};

const OK: Answer = { status: 200, body: '{"ok":true}' };

const SECONDARY: Answer = {
  status: 403,
  body: '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."}',
};

/** What `gh api` prints: the body on stdout, after the response headers only
 * when `--include` asks for them, and `gh: <message> (HTTP n)` on stderr. */
function output(args: string[], answer: Answer): CommandOutput {
  const success = answer.status < 400;
  const headers =
    args.includes("-i") || args.includes("--include")
      ? [
          `HTTP/2.0 ${answer.status} status`,
          "X-Ratelimit-Remaining: 4999",
          "X-Ratelimit-Resource: core",
          ...(answer.retryAfter === undefined
            ? []
            : [`Retry-After: ${answer.retryAfter}`]),
          "",
          "",
        ].join("\r\n")
      : "";
  const encoder = new TextEncoder();
  return {
    success,
    code: success ? 0 : 1,
    stdout: encoder.encode(headers + answer.body),
    stderr: encoder.encode(
      success
        ? ""
        : `gh: ${(JSON.parse(answer.body) as { message: string }).message} (HTTP ${answer.status})\n`,
    ),
  };
}

/** Answers `gh api` with `answers` in order, the last one from then on, and
 * `rate_limit` with a primary bucket that has requests left. After 20 calls
 * it succeeds, so a client with no bound fails the test and does not hang. */
function ghAnswers(answers: Answer[]): () => number {
  let calls = 0;
  setGhRunner(async (args) => {
    if (args.includes("rate_limit")) {
      const reset = Math.floor(Date.now() / 1000) + 3600;
      const row = { limit: 5000, remaining: 4999, reset };
      return output(args, {
        status: 200,
        body: JSON.stringify({ resources: { core: row, search: row } }),
      });
    }
    const index = calls++;
    if (index >= 20) return output(args, OK);
    return output(args, answers[Math.min(index, answers.length - 1)]!);
  });
  return () => calls;
}

test("gh waits out a secondary rate limit and returns the success", async () => {
  const calls = ghAnswers([SECONDARY, OK]);
  const body = await new GhClient().request<{ ok: boolean }>("repos/a/b");
  assert.deepEqual(body, { ok: true });
  assert.equal(calls(), 2);
  assert.ok(waits.length > 0, "the retry was sent with no wait");
});

test("gh tries a write again after a secondary rate limit", async () => {
  const calls = ghAnswers([SECONDARY, OK]);
  const body = await new GhClient().write<{ ok: boolean }>(
    "repos/a/b/issues/1/comments",
    { body: "x" },
  );
  assert.deepEqual(body, { ok: true });
  assert.equal(calls(), 2);
  assert.ok(waits.length > 0, "the retry was sent with no wait");
});

test("gh tries a PATCH again after a 429 secondary rate limit", async () => {
  const calls = ghAnswers([{ ...SECONDARY, status: 429 }, OK]);
  const body = await new GhClient().updateCheckRun<{ ok: boolean }>(
    "repos/a/b/check-runs/1",
    { status: "completed" },
  );
  assert.deepEqual(body, { ok: true });
  assert.equal(calls(), 2);
});

test("gh waits as long as retry-after says", async () => {
  const calls = ghAnswers([{ ...SECONDARY, retryAfter: 7 }, OK]);
  const body = await new GhClient().request<{ ok: boolean }>("repos/a/b");
  assert.deepEqual(body, { ok: true });
  assert.equal(calls(), 2);
  assert.deepEqual(waits, [7000]);
});

test("gh retries a refusal with retry-after that names no secondary limit", async () => {
  const calls = ghAnswers([
    { status: 429, body: '{"message":"Too Many Requests"}', retryAfter: 11 },
    OK,
  ]);
  const body = await new GhClient().request<{ ok: boolean }>("repos/a/b");
  assert.deepEqual(body, { ok: true });
  assert.equal(calls(), 2);
  assert.deepEqual(waits, [11_000]);
});

test("gh stops after three attempts with a rate limit error", async () => {
  const calls = ghAnswers([SECONDARY]);
  await assert.rejects(new GhClient().request("repos/a/b"), /rate limit/i);
  assert.equal(calls(), 3);
});

test("gh stops retrying a write that stays rate limited", async () => {
  const calls = ghAnswers([{ ...SECONDARY, retryAfter: 1 }]);
  await assert.rejects(
    new GhClient().write("repos/a/b/issues/1/comments", { body: "x" }),
    /rate limit/i,
  );
  assert.equal(calls(), 3);
});

test("gh does not retry a refusal for missing permission", async () => {
  const calls = ghAnswers([
    {
      status: 403,
      body: '{"message":"Resource not accessible by integration"}',
    },
    OK,
  ]);
  await assert.rejects(
    new GhClient().write("repos/a/b/issues/1/comments", { body: "x" }),
    { code: "github_forbidden" },
  );
  assert.equal(calls(), 1);
  assert.deepEqual(waits, []);
});
