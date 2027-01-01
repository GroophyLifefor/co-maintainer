/** What one unit does for a sequence of answers and failures: every request,
 * wait, log line, stored record, persist and usage call, in order. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { AiBatch } from "./batch.ts";
import { OutputLimitError } from "./output_limit.ts";
import { cacheDeletePrefix, cacheGet } from "../store/cache_db.ts";
import { withLogSink } from "../util/log.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { AiProvider, AiResponse } from "../types.ts";

isolateTestFile();

/** `limit`, `429` and `error` throw. `bad` fails validation, `cut` fails it and
 * was cut, `cut-valid` passes it and was cut. */
type Step = "ok" | "bad" | "cut" | "cut-valid" | "limit" | "429" | "error";

function answer(step: Step): AiResponse {
  if (step === "limit") throw new OutputLimitError("reached its output limit");
  if (step === "429") throw new Error("failed with 429");
  if (step === "error") throw new Error("server error 500");
  return {
    text: step === "bad" || step === "cut" ? "no" : "yes",
    ...(step === "cut" || step === "cut-valid"
      ? { cutOff: true as const }
      : {}),
    tokensIn: 1,
    tokensOut: 1,
    model: "mock",
    provider: "openrouter",
  };
}

/** Runs one growing request on a mocked clock and returns what happened. */
async function trace(
  steps: Step[],
  options: { usageFails?: boolean } = {},
): Promise<string[]> {
  const repo = `steps-${crypto.randomUUID()}`;
  const events: string[] = [];
  let calls = 0;
  // reset() also puts back the real setTimeout that the wrapper below replaces.
  try {
    mock.timers.enable({ apis: ["setTimeout"] });
    const timeout = globalThis.setTimeout;
    globalThis.setTimeout = ((done: () => void, ms: number) => {
      events.push(`wait ${ms}ms`);
      return timeout(done, ms);
    }) as typeof setTimeout;
    const provider: AiProvider = {
      async complete(request) {
        const step = steps[calls++] ?? "ok";
        events.push(
          `call ${request.maxTokens} callerRetries=${request.callerRetries}`,
        );
        return answer(step);
      },
    };
    const batch = new AiBatch(provider, repo, 1, "mock:v1", (_, response) =>
      response.text === "yes" ? null : "not yes",
    );
    const inner = batch as unknown as { persist(): Promise<void> };
    const persist = inner.persist.bind(batch);
    inner.persist = async () => {
      await persist();
      events.push("persist");
    };
    let settled = false;
    const run = withLogSink(
      (_, message) => events.push(message.replace(/\b[0-9a-f]{8}\b/, "<id>")),
      () =>
        batch.run(
          [{ job: "job", prompt: "p", maxTokens: 10, growOnCutOff: true }],
          async (job, response) => {
            events.push(`usage ${job} ${response.text}`);
            if (options.usageFails) throw new Error("usage failed");
          },
        ),
    )
      .then(
        ([result]) => events.push(`result ${result?.text}`),
        (error: Error) => events.push(`threw ${error.message}`),
      )
      .finally(() => (settled = true));
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(1_000);
    }
    await run;
    const stored = await cacheGet("ai-jobs", `${repo}:mock:v1`);
    events.push(
      `stored ${Object.values(JSON.parse(stored ?? "{}") as object)
        .map((record) => `${record.status} ${record.response.text}`)
        .join()}`,
    );
    return events;
  } finally {
    try {
      mock.timers.reset();
    } finally {
      await cacheDeletePrefix("ai-jobs", `${repo}:`);
    }
  }
}

const EXPECTED = JSON.parse(
  readFileSync(new URL("batch_steps.expected.json", import.meta.url), "utf8"),
) as Record<string, string[]>;

const SEQUENCES: Record<string, Step[]> = {
  "a first answer that passes": ["ok"],
  "six rate limits give up": ["429", "429", "429", "429", "429", "429"],
  "three errors give up": ["error", "error", "error"],
  "a late rate limit waits by attempt": ["error", "error", "429", "ok"],
  "an error after rate limits uses the short bound": ["429", "429", "error"],
  "three output limits grow then give up": ["limit", "limit", "limit"],
  "a rejected answer is dropped": ["bad", "bad", "bad"],
  "a cut rejected answer grows": ["cut", "bad", "ok"],
  "a cut valid answer is kept last": ["cut-valid", "cut-valid", "cut-valid"],
  "a rejected answer after rate limits is dropped": [
    "429",
    "429",
    "429",
    "bad",
  ],
  "a cut valid answer after rate limits is kept": [
    "429",
    "429",
    "429",
    "cut-valid",
  ],
};

for (const [name, steps] of Object.entries(SEQUENCES)) {
  test(name, async () => {
    assert.deepStrictEqual(await trace(steps), EXPECTED[name]);
  });
}

test("a usage sink that fails ends the run after the result is stored", async () => {
  assert.deepStrictEqual(
    await trace(["ok"], { usageFails: true }),
    EXPECTED["usage fails"],
  );
});
