import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { callModel, withRetrySignal } from "./retry.ts";
import type { AiRequest } from "../types.ts";

test("a cancel after the wait ends still stops the next attempt", async () => {
  const cancel = new AbortController();
  let sends = 0;
  mock.method(console, "log", () => {});
  mock.method(console, "info", () => {});
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = withRetrySignal(cancel.signal, () =>
      callModel(
        {} as AiRequest,
        () => {
          sends++;
          return Promise.resolve(new Response("", { status: 503 }));
        },
        (response) => response.text(),
      ),
    );
    await new Promise((done) => setImmediate(done));
    // The wait is over, but the call has not resumed yet.
    mock.timers.tick(2000);
    cancel.abort();
    const { response } = await running;
    assert.equal(response.status, 503);
    assert.equal(sends, 1);
  } finally {
    mock.timers.reset();
    mock.restoreAll();
  }
});
