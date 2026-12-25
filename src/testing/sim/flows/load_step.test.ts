/** A `LOAD_RATE` load step, run end to end under `npm test`, and the pieces
 * it is built on. The flow reads its knobs when it is imported, so they are
 * set first. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Printer, type RunSettings, runFlow } from "../flow.ts";
import { rollBudget, type SimBudget } from "../github.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

test("a budget with a window starts over by itself, one without does not", () => {
  const spent = (windowS?: number): SimBudget => ({
    limit: 100,
    remaining: 3,
    resetAt: 1000,
    used: 97,
    ...(windowS ? { windowS } : {}),
  });
  const rolling = spent(60);
  rollBudget(rolling, 999_000);
  assert.equal(rolling.remaining, 3);
  // Two windows and a half later, in one jump.
  rollBudget(rolling, 1_150_000);
  assert.deepEqual(
    [rolling.remaining, rolling.resetAt, rolling.used, rolling.mostUsed],
    [100, 1180, 0, 97],
  );
  const fixed = spent();
  rollBudget(fixed, 9_000_000);
  assert.equal(fixed.remaining, 3);
});

test("LOAD_RATE: reviews the budget holds back show up in the wait", async (t) => {
  // An hour of 5 seconds, and requests for only some of the 8 reviews in it.
  const knobs = {
    LOAD_RATE: "3600",
    LOAD_PRS: "8",
    LOAD_SPEED: "720",
    LOAD_AI_MS: "1000",
    LOAD_BUDGET: "60",
  };
  const before = Object.keys(knobs).map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  });
  Object.assign(process.env, knobs);
  const load = await import("./load.ts");
  assert.equal(load.percentile([5, 1, 4, 2, 3], 0.5), 3);
  assert.equal(load.percentile([5, 1, 4, 2, 3], 0.95), 5);
  assert.equal(load.percentile([], 0.95), 0);

  const result = await runFlow(load.default, settings(), quiet);
  const failed = [
    ...result.steps.filter((step) => !step.ok),
    ...result.checks.filter((check) => !check.ok),
  ];
  assert.deepEqual(failed, []);
  const line = result.checks.find(
    (check) => check.name === "load step: review wait",
  )!.detail;
  assert.match(line, /^3600 PRs\/hour · wait median /);
  assert.match(line, /busiest budget window \d+ of 60 /);
  // A held review waits for the next window, most of an hour away.
  const p95 = Number(/p95 ([\d.]+) min/.exec(line)![1]);
  assert.ok(p95 > 30, line);
});

test("a LOAD_RATE that means too many pull requests is refused", async (t) => {
  const before = [process.env.LOAD_RATE, process.env.LOAD_PRS];
  t.after(() => {
    for (const [i, key] of ["LOAD_RATE", "LOAD_PRS"].entries()) {
      if (before[i] === undefined) delete process.env[key];
      else process.env[key] = before[i];
    }
  });
  process.env.LOAD_RATE = "1e12";
  delete process.env.LOAD_PRS;
  // A query gives a fresh copy of the module, which reads the knobs again.
  const fresh = "./load.ts?too-many";
  await assert.rejects(import(fresh), /at most 100000 pull requests/);
});

test("a LOAD_PRS that is not a whole number of 1 or more is refused", async (t) => {
  const before = process.env.LOAD_PRS;
  t.after(() => {
    if (before === undefined) delete process.env.LOAD_PRS;
    else process.env.LOAD_PRS = before;
  });
  for (const [i, value] of ["0", "-1", "1.5", "", "many"].entries()) {
    process.env.LOAD_PRS = value;
    const fresh = `./load.ts?bad-prs-${i}`;
    await assert.rejects(import(fresh), /LOAD_PRS must be a whole number/);
  }
});
