/** The license-free-fall flow, run end to end under `npm test`. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Printer, RunSettings } from "../flow.ts";
import { runFlow } from "../flow.ts";
import flow from "./license_free_fall.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

test("license-free-fall: the flow passes, with no failing step or check", async () => {
  const result = await runFlow(flow, settings(), quiet);
  const failed = [
    ...result.steps.filter((step) => !step.ok),
    ...result.checks.filter((check) => !check.ok),
  ];
  assert.deepEqual(failed, []);
  const names = result.checks.map((check) => check.name);
  for (const name of [
    "the bound license opens its modules",
    "on day 31 after the end the state is free and no module stays open",
    "the review rows and findings from before the fall are the same rows after it",
    "a pull request opened on GitHub after the fall is reviewed",
  ]) {
    assert.ok(names.includes(name), `the check did not run: ${name}`);
  }
});
