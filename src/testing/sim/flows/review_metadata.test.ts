/** The review-metadata flow, run end to end under `npm test`. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Printer, RunSettings } from "../flow.ts";
import { runFlow } from "../flow.ts";
import reviewMetadataFlow from "./review_metadata.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

test("review-metadata: the flow passes, with no failing step or check", async () => {
  const result = await runFlow(reviewMetadataFlow, settings(), quiet);
  const failed = [
    ...result.steps.filter((step) => !step.ok),
    ...result.checks.filter((check) => !check.ok),
  ];
  assert.deepEqual(failed, []);
  // The flow's own checks ran, each by name. A count would let inherited
  // checks stand in for one that did not run.
  const names = result.checks.map((check) => check.name);
  for (const name of [
    "by default the block carries every line and no hidden marker",
    "chosen lines are the only ones posted",
    "a hidden block leaves no Metadata section",
    "a review with a hidden block is still known as the App's own",
  ]) {
    assert.ok(names.includes(name), `the check did not run: ${name}`);
  }
});
