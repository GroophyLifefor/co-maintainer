/** An incremental review reads the compare endpoint, which lists at most 300
 * files. An answer that long may be cut off, so the changes cannot be read:
 * the round does not widen to the whole pull request, reviews nothing and
 * does not approve. Run against the simulated GitHub, which caps a compare
 * as GitHub does. */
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

const CAP_LINE =
  "the compare answer is at GitHub's 300-file cap, the changes since the last round cannot be read";

const STEP = {
  served: "serve a repository with guides",
  opened: "a pull request is opened and reviewed",
  pushed: "a large push is reviewed",
};

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

type Review = {
  scope: string;
  base_sha: string;
  head_sha: string;
  status: string;
};

type Outcome = {
  review?: Review;
  openedHead: string;
  pushedHead: string;
  pullBase: string;
  compared: boolean;
  reviewed: boolean;
  event: string;
  capLines: { level: string }[];
};

/** Opens a pull request, has it reviewed, then pushes `count` new files and
 * reports how that round was reviewed. */
async function reviewPush(count: number): Promise<Outcome> {
  const outcome: Outcome = {
    openedHead: "",
    pushedHead: "",
    pullBase: "",
    compared: false,
    reviewed: false,
    event: "",
    capLines: [],
  };
  const flow = defineFlow({
    name: `compare-cap-${count}`,
    description: `an incremental review of a push of ${count} files`,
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
          const { updateRepoSettings } =
            await import("../../../store/repos.ts");
          updateRepoSettings(APP_REPO, { review_scope: "incremental" });
        },
      },
      {
        name: STEP.opened,
        async run(sim: Sim) {
          const pull = sim.github.openPull(APP_REPO, {
            title: "Add a note",
            files: { "notes/first.txt": "first\n" },
          });
          sim.state.pull = pull;
          outcome.openedHead = pull.headSha;
          await deliverOpened(sim, pull);
        },
      },
      {
        name: STEP.pushed,
        async run(sim: Sim) {
          const pull = sim.state.pull as SimPull;
          const files = Object.fromEntries(
            Array.from({ length: count }, (_, index) => [
              `notes/n${index}.txt`,
              `note ${index}\n`,
            ]),
          );
          await pushRound(sim, pull, files, "Add notes");
          outcome.pushedHead = pull.headSha;
          outcome.pullBase = sim.world
            .git(sim.world.repos.get(APP_REPO)!, ["rev-parse", "main"])
            .toString()
            .trim();
          outcome.review = appRows<Review>(
            sim,
            "SELECT scope, base_sha, head_sha, status FROM reviews WHERE head_sha = ?",
            pull.headSha,
          )[0];
          outcome.compared = sim.trace.github.some((call) =>
            call.url.includes(
              `/compare/${outcome.openedHead}...${pull.headSha}`,
            ),
          );
          outcome.reviewed = sim.trace.completions.some(
            (call) =>
              call.step === STEP.pushed && call.job === "review_pull_request",
          );
          const review = writesIn(sim, STEP.pushed).find(
            (write) =>
              write.method === "POST" &&
              write.path === `repos/${APP_REPO}/pulls/${pull.number}/reviews`,
          );
          outcome.event = String(
            (review?.body as Record<string, unknown> | undefined)?.event ?? "",
          );
          outcome.capLines = appRows<{ level: string }>(
            sim,
            "SELECT l.level FROM job_logs l JOIN reviews r ON r.job_id = l.job_id WHERE r.head_sha = ? AND l.message = ?",
            pull.headSha,
            CAP_LINE,
          );
        },
      },
    ],
  });
  const result = await runFlow(flow, settings(), quiet);
  assert.deepEqual(
    result.steps.filter((step) => !step.ok),
    [],
  );
  return outcome;
}

test("a compare answer of 300 files is not widened to the whole pull request", async () => {
  const outcome = await reviewPush(300);
  assert.ok(outcome.compared, "the compare was not asked for");
  assert.equal(outcome.review?.status, "posted");
  assert.equal(outcome.review?.scope, "incremental");
  assert.equal(outcome.review?.base_sha, outcome.openedHead);
  assert.ok(!outcome.reviewed, "the model reviewed the round");
  assert.equal(outcome.event, "COMMENT");
  assert.deepEqual(
    outcome.capLines.map((line) => line.level),
    ["info"],
  );
});

test("a compare answer of 299 files stays an incremental review", async () => {
  const outcome = await reviewPush(299);
  assert.ok(outcome.compared, "the compare was not asked for");
  assert.equal(outcome.review?.status, "posted");
  assert.equal(outcome.review?.scope, "incremental");
  assert.equal(outcome.review?.base_sha, outcome.openedHead);
  assert.deepEqual(outcome.capLines, []);
});
