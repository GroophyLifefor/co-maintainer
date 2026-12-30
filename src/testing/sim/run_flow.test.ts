/** What `runFlow` does around the steps: the order of its parts, what it
 * answers, and what it undoes when a part fails. */
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { type Flow, type Printer, type RunSettings, runFlow } from "./flow.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

function settings(): RunSettings {
  return {
    mode: "fake",
    provider: "openrouter",
    lowModel: "simulate/low",
    highModel: "simulate/high",
    origin: performance.now(),
  };
}

const empty: Flow = { name: "empty", description: "no steps", steps: [] };

/** What a flow run replaces in this process, to compare before and after. */
const globals = () => ({
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
  home: process.env.HOME,
});

/** The sandbox of the world that owns the env now. */
const sandboxRoot = () => dirname(process.env.HOME!);

test("steps, scores, checks and printing come in one order", async () => {
  const seen: string[] = [];
  const printer: Printer = {
    step: (step) => seen.push(`step ${step.name} ${step.ok}`),
    check: (check) => seen.push(`check ${check.name}`),
    score: (score) => seen.push(`score ${score.name}`),
  };
  const result = await runFlow(
    {
      name: "order",
      description: "the order",
      steps: [
        { name: "one", run: (sim) => `in ${sim.trace.step}` },
        { name: "quiet failure", expectError: true, run() {} },
        {
          name: "never",
          run() {
            seen.push("never ran");
          },
        },
      ],
      scores(sim) {
        seen.push(`scores() in ${sim.trace.step}`);
        return [{ name: "own", value: 1, detail: "", fakeAi: true }];
      },
      checks(sim) {
        seen.push(`checks() in ${sim.trace.step}`);
        return [{ name: "own check", ok: true, detail: "" }];
      },
    },
    settings(),
    printer,
  );
  assert.deepEqual(seen.slice(0, 7), [
    "step order: sandbox ready true",
    "step order: one true",
    "step order: quiet failure false",
    "scores() in scores",
    "step order: scores true",
    "checks() in checks",
    "check own check",
  ]);
  assert.deepEqual(seen.slice(6), [
    ...result.checks.map((check) => `check ${check.name}`),
    ...result.scores.map((score) => `score ${score.name}`),
  ]);
  assert.equal(result.steps[1]!.detail, "in one");
  assert.equal(result.steps[2]!.detail, "no error, one was expected");
  assert.equal(result.scores[0]!.name, "own");
  assert.equal(result.checks[0]!.name, "own check");
  assert.equal(result.passed, false);
  assert.deepEqual(Object.keys(result), [
    "name",
    "description",
    "passed",
    "startMs",
    "durationMs",
    "steps",
    "checks",
    "scores",
    "trace",
  ]);
  assert.deepEqual(Object.keys(result.trace), [
    "github",
    "githubWrites",
    "ai",
    "completions",
    "remote",
    "webhooks",
    "jobs",
    "cli",
    "credentials",
    "faults",
    "unusedAiRules",
    "leaks",
    "logs",
    "git",
    "files",
    "databases",
  ]);
});

test("scores and checks that throw are reported, the inherited checks still run", async () => {
  const result = await runFlow(
    {
      ...empty,
      scores() {
        throw new Error("no judge");
      },
      checks() {
        throw new Error("bad check");
      },
    },
    settings(),
    quiet,
  );
  assert.deepEqual(result.scores[0], {
    name: "flow scores",
    value: null,
    detail: "",
    fakeAi: true,
    skipped: "failed: no judge",
  });
  assert.ok(result.scores.length > 1, "the common scores follow");
  assert.deepEqual(result.checks[0], {
    name: "flow checks ran",
    ok: false,
    detail: "bad check",
  });
  assert.ok(result.checks.length > 1, "the inherited checks follow");
  assert.equal(result.passed, false);
});

test("the sandbox and its env go when the flow ends, unless it is kept", async () => {
  const before = globals();
  const shellEnv = { ...process.env };
  for (const keep of [false, true]) {
    let root = "";
    const look: Flow["steps"][number] = {
      name: "look",
      run: (sim) => void (root = sim.world.root),
    };
    try {
      await runFlow({ ...empty, steps: [look] }, settings(), quiet, keep);
      assert.equal(existsSync(root), keep);
      assert.equal(globalThis.fetch, before.fetch);
      assert.equal(globalThis.setTimeout, before.setTimeout);
      // A kept sandbox keeps the env that points into it.
      assert.equal(sandboxRoot() === root, keep);
    } finally {
      if (keep) {
        if (root) rmSync(root, { recursive: true, force: true });
        process.env = shellEnv;
      }
    }
  }
});

test("a setup that fails half way undoes what it installed", async () => {
  const before = globals();
  let root = "";
  let reads = 0;
  const broken = settings();
  // Read once before anything is installed, and again while `sim` is built.
  Object.defineProperty(broken, "judge", {
    get() {
      if (++reads === 1) return undefined;
      root = sandboxRoot();
      assert.notEqual(globalThis.fetch, before.fetch);
      throw new Error("setup broke");
    },
  });
  await assert.rejects(runFlow(empty, broken, quiet), /setup broke/);
  assert.deepEqual(globals(), before);
  assert.equal(existsSync(root), false);
});

test("a printer that throws on the first line still stops and removes everything", async () => {
  const before = globals();
  let root = "";
  const printer: Printer = {
    ...quiet,
    step() {
      root = sandboxRoot();
      throw new Error("printer broke");
    },
  };
  await assert.rejects(runFlow(empty, settings(), printer), /printer broke/);
  assert.deepEqual(globals(), before);
  assert.equal(existsSync(root), false);
});

test("an undo that throws does not keep the rest installed", async () => {
  const before = globals();
  let root = "";
  let stopped = false;
  await runFlow(
    {
      ...empty,
      steps: [
        {
          name: "break stop",
          run(sim) {
            root = sim.world.root;
            sim.server.stop = () => {
              stopped = true;
              throw new Error("stop broke");
            };
          },
        },
      ],
    },
    settings(),
    quiet,
  );
  assert.ok(stopped);
  assert.deepEqual(globals(), before);
  assert.equal(existsSync(root), false);
});
