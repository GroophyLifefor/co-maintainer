/** The installation flow, run end to end under `npm test`. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Printer, RunSettings } from "../flow.ts";
import { runFlow } from "../flow.ts";
import installationFlow from "./installation.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

test("installation: the flow passes, with no failing step or check", async () => {
  const result = await runFlow(installationFlow, settings(), quiet);
  const failed = [
    ...result.steps.filter((step) => !step.ok),
    ...result.checks.filter((check) => !check.ok),
  ];
  assert.deepEqual(failed, []);
  // The flow's own twelve checks ran, not only the inherited ones.
  assert.ok(result.checks.length >= 18);
});

test("installation: with nothing recorded by the steps, each check fails with its detail", async () => {
  const result = await runFlow(
    {
      ...installationFlow,
      checks(sim) {
        for (const key of Object.keys(sim.state)) delete sim.state[key];
        return installationFlow.checks!(sim);
      },
    },
    settings(),
    quiet,
  );
  const own = result.checks
    .slice(0, 12)
    .map(({ name, ok, detail }) => [
      name,
      ok,
      detail.replace(/removed_at \S+/, "removed_at <time>"),
    ]);
  assert.deepEqual(own, [
    [
      "a new installation is recorded with its account, type and permissions",
      false,
      "no row",
    ],
    [
      "a repository removed from the installation is turned off",
      false,
      "undefined · active undefined",
    ],
    [
      "a pull request on the removed repository is skipped: no job, no review",
      false,
      "undefined  · 0 jobs · 0 reviews",
    ],
    ["a deleted installation is marked removed", true, "removed_at <time>"],
    [
      "a repository added back stays off, records that GitHub removed it and when it came back, and the return is audited as GitHub",
      false,
      "active undefined · removed empty · returned empty · 2 audit rows",
    ],
    [
      "the dashboard home shows the notice with a Resume button",
      false,
      "no notice",
    ],
    [
      "a pull request before resume queues no review",
      false,
      "undefined  · 0 jobs",
    ],
    [
      "resume needs a session and the request header",
      false,
      "no session undefined · no header undefined",
    ],
    [
      "resume turns it on without an init: 200, marks cleared, audited as the owner, no setup job, the notice gone, Knowledge shows what changed since",
      false,
      "status undefined · active undefined · setup jobs undefined · audit admin,admin · notice gone · knowledge ",
    ],
    ["a pull request after resume is reviewed", false, "undefined  · no job"],
    [
      "a reinstall takes the same path: the new installation id, off, the notice, and resume works",
      false,
      "installation undefined · active undefined · resume undefined",
    ],
    [
      "a repository turned off by hand gets no notice when GitHub adds it back",
      false,
      "remove undefined · returned empty",
    ],
  ]);
});
