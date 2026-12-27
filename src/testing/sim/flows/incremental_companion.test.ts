/** On a repository with incremental scope, a companion that changed between
 * two rounds does not turn the next round into a whole-pr review. The round
 * reads what changed, does not approve and names the companion, and so does
 * the one after it. Run against the simulated GitHub. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { defineFlow, runFlow } from "../flow.ts";
import type { Printer, RunSettings, Sim } from "../flow.ts";
import type { SimPull } from "../github.ts";
import {
  APP_REPO,
  appRows,
  deliverOpened,
  pushRound,
  serveRepo,
  writesIn,
} from "./app.ts";
import { INIT_AI } from "./init.ts";

type Json = Record<string, unknown>;

const DOCS = "sim/docs";
const BRANCH = "feature/notes";

const STEP = {
  served: "serve a repository with a companion",
  opened: "a pull request is opened and reviewed",
  second: "the companion and the pull request change",
  third: "only the pull request changes",
};

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

type Outcome = {
  scope?: string;
  prompts: string;
  event: string;
  body: string;
  conclusion: string;
};

function outcomeOf(sim: Sim, step: string, pull: SimPull): Outcome {
  const writes = writesIn(sim, step);
  const review = writes.find(
    (item) =>
      item.method === "POST" &&
      item.path === `repos/${APP_REPO}/pulls/${pull.number}/reviews`,
  )?.body as Json | undefined;
  const checks = writes
    .filter((item) => item.path.includes("/check-runs"))
    .map((item) => item.body as Json)
    .filter((body) => body.status === "completed");
  return {
    scope: appRows<{ scope: string }>(
      sim,
      "SELECT scope FROM reviews WHERE head_sha = ?",
      pull.headSha,
    )[0]?.scope,
    prompts: sim.trace.completions
      .filter(
        (call) => call.step === step && call.job === "review_pull_request",
      )
      .map((call) => call.firstUser)
      .join("\n"),
    event: String(review?.event ?? ""),
    body: String(review?.body ?? ""),
    conclusion: String(checks.at(-1)?.conclusion ?? ""),
  };
}

test("a changed companion leaves later rounds incremental and unapproved", async () => {
  const rounds: Outcome[] = [];
  const flow = defineFlow({
    name: "incremental-companion",
    description: "incremental rounds after a companion changed",
    ai: [
      ...INIT_AI,
      {
        name: "any review",
        job: "review_pull_request",
        prompt: /[\s\S]*/,
        reply: { findings: [] },
      },
    ],
    steps: [
      {
        name: STEP.served,
        async run(sim: Sim) {
          await serveRepo(sim);
          sim.repo(DOCS, { "README.md": "# docs\n" });
          await sim.cli(["set", `--repo=${APP_REPO}`, `--companions=${DOCS}`]);
          const { updateRepoSettings } =
            await import("../../../store/repos.ts");
          updateRepoSettings(APP_REPO, { review_scope: "incremental" });
        },
      },
      {
        name: STEP.opened,
        async run(sim: Sim) {
          sim.state.docs = sim.github.openPull(DOCS, {
            title: "Document the note",
            branch: BRANCH,
            files: { "guide/note.md": "note\n" },
          });
          const pull = sim.github.openPull(APP_REPO, {
            title: "Add a note",
            branch: BRANCH,
            files: { "notes/first.txt": "markerFirst\n" },
          });
          sim.state.pull = pull;
          await deliverOpened(sim, pull);
          rounds.push(outcomeOf(sim, STEP.opened, pull));
        },
      },
      {
        name: STEP.second,
        async run(sim: Sim) {
          const pull = sim.state.pull as SimPull;
          sim.github.push(
            sim.state.docs as SimPull,
            { "guide/note.md": "another note\n" },
            "rewrite",
          );
          await pushRound(
            sim,
            pull,
            { "notes/second.txt": "markerSecond\n" },
            "Add a second note",
          );
          rounds.push(outcomeOf(sim, STEP.second, pull));
        },
      },
      {
        name: STEP.third,
        async run(sim: Sim) {
          const pull = sim.state.pull as SimPull;
          await pushRound(
            sim,
            pull,
            { "notes/third.txt": "markerThird\n" },
            "Add a third note",
          );
          rounds.push(outcomeOf(sim, STEP.third, pull));
        },
      },
    ],
  });
  const result = await runFlow(flow, settings(), quiet);
  assert.deepEqual(
    result.steps.filter((step) => !step.ok),
    [],
  );

  const [first, second, third] = rounds as [Outcome, Outcome, Outcome];
  assert.equal(first.event, "APPROVE", first.body);
  for (const [round, sent] of [
    [second, "markerSecond"],
    [third, "markerThird"],
  ] as const) {
    assert.equal(round.scope, "incremental");
    assert.ok(round.prompts.includes(sent), `${sent} was not sent`);
    assert.ok(!round.prompts.includes("markerFirst"), "first.txt was resent");
    assert.equal(round.event, "COMMENT", round.body);
    assert.equal(round.conclusion, "neutral");
    // The companions line of the metadata does not count as the reason.
    const summary = round.body.split("<details>")[0]!;
    assert.match(summary, /companion[^\n]*chang|chang[^\n]*companion/i);
  }
});
