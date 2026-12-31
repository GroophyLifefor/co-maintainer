/** The whole list of steps and checks `runFlow` answers for a registered
 * flow. It has its own file: the flow runs the CLI, which captures stdout, and
 * in a file with other tests that loses their reports under `node --test`. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Printer, type RunSettings, runFlow } from "./flow.ts";
import probeFlow from "./flows/probe.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

/** The inherited checks, in the order a result lists them. */
const inheritedChecks = [
  "no call left the simulation",
  "every GitHub call answered",
  "every AI call scripted",
  "no secret in the trace, logs, files or GitHub",
  "cost recorded for every AI call",
  "one system prompt per conversation",
  "every planned fault happened",
  "every AI rule answered",
];

test("a registered flow gives these steps and these checks, all passing", async () => {
  const result = await runFlow(probeFlow, settings(), quiet);
  assert.deepEqual(
    result.steps.map((step) => [step.name, step.ok]),
    [
      "sandbox ready",
      "a repository with merged pull requests",
      "probe in human output",
      "probe --json",
      "the recommended init runs",
      "probe on a repository that does not exist",
      "scores",
    ].map((name) => [`probe: ${name}`, true]),
  );
  assert.deepEqual(
    result.checks.map((check) => [check.name, check.ok]),
    [
      "probe exits 0 and recommends an init command for the repository",
      "probe --json prints one document: ok, the repo, a recommended init command and an estimate",
      "probe reads GitHub and writes nothing",
      "probe asks no model: its only AI host call is the provider's price list",
      "the recommended init makes no more GitHub calls than probe estimated",
      "probe on a repository that does not exist fails with a message that names it, not a stack",
      ...inheritedChecks,
    ].map((name) => [name, true]),
  );
  assert.equal(result.passed, true);
});
