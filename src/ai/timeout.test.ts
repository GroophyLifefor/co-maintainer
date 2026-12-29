/** The AI request timeout: 15 minutes unless the dashboard says otherwise,
 * and the limit really reaches `fetch`. Node's own limit is 300 seconds,
 * which a thinking model on a large pull request outlasted. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  aiDispatcher,
  aiTimeoutInit,
  aiTimeoutMs,
  DEFAULT_AI_TIMEOUT_MINUTES,
} from "./timeout.ts";
import { guardedDispatcher } from "./egress.ts";
import { isolateTestFile } from "../testing/locations.ts";

// aiTimeoutInit reads the config. Keep it in a temp home, never the
// developer's real one.
isolateTestFile();

test("the default is 15 minutes", () => {
  assert.equal(DEFAULT_AI_TIMEOUT_MINUTES, 15);
  assert.equal(aiTimeoutMs({}), 15 * 60_000);
});

test("a saved timeout in minutes is used", () => {
  assert.equal(aiTimeoutMs({ aiTimeoutMinutes: 30 }), 30 * 60_000);
});

test("zero, a negative or a non number falls back to the default", () => {
  for (const value of [0, -5, Number.NaN, "20" as unknown as number]) {
    assert.equal(aiTimeoutMs({ aiTimeoutMinutes: value }), 15 * 60_000);
  }
});

test("one dispatcher per limit, a new one when the limit changes", () => {
  const first = aiDispatcher(60_000);
  assert.equal(aiDispatcher(60_000), first);
  assert.notEqual(aiDispatcher(120_000), first);
});

test("the fetch option carries the dispatcher for the configured limit", () => {
  const init = aiTimeoutInit() as unknown as { dispatcher: unknown };
  assert.equal(init.dispatcher, aiDispatcher(15 * 60_000));
});

// Node's own fetch is what the AI calls use, and on Node 24 it speaks another
// undici version than the dispatcher's. A request has to get through.
test("Node's fetch reaches a server through the AI and guarded dispatchers", async () => {
  const server = createServer((req, res) => req.pipe(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    for (const dispatcher of [
      aiDispatcher(10_000),
      guardedDispatcher(10_000),
    ]) {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: "sent",
        dispatcher,
      } as unknown as RequestInit);
      assert.equal(await response.text(), "sent");
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("fetch gives up after the dispatcher's limit, not Node's own", async () => {
  // The server never answers. A late answer would race the client's timer,
  // which undici runs on a coarse clock (about a second, worse on Windows), so
  // the answer could arrive first and the request would not time out at all.
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const init = { dispatcher: aiDispatcher(100) } as unknown as RequestInit;
    const error = await fetch(`http://127.0.0.1:${port}/`, init).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    assert.equal(
      (error as { cause?: { code?: string } } | undefined)?.cause?.code,
      "UND_ERR_HEADERS_TIMEOUT",
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await aiDispatcher(60_000).close();
  }
});
