/** A push review reads the compare endpoint, which lists at most 300 files. An
 * answer that long may be cut off, so the review of the listed files says in
 * its result and its log that the rest were not reviewed. A diff the CI step
 * sent is not a compare answer. Run against the simulated GitHub, which caps a
 * compare as GitHub does. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { defineFlow, runFlow } from "../flow.ts";
import type { Printer, RunSettings, Sim } from "../flow.ts";
import { APP_REPO, appRows, serveRepo } from "./app.ts";
import { INIT_AI } from "./init.ts";

// punctuation: code, the exact notice the task asks the product to write
const NOTICE =
  "GitHub listed only the first 300 changed files of this push; files after them were not reviewed";

const STEP = {
  served: "serve a repository with guides",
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

type Result = {
  revision: { files: number };
  warnings: { code: string; message: string }[];
};

type Outcome = {
  before: string;
  after: string;
  status?: string;
  result?: Result;
  compared: boolean;
  logs: { level: string; message: string }[];
};

/** Pushes `count` new files onto the default branch and reports how the push
 * review went. The diff comes from the App's compare call, or with `from: "ci"`
 * from the CI step. */
async function reviewPush(
  count: number,
  from: "app" | "ci" = "app",
): Promise<Outcome> {
  const outcome: Outcome = {
    before: "",
    after: "",
    compared: false,
    logs: [],
  };
  const names = Array.from(
    { length: count },
    (_, index) => `notes/n${index}.txt`,
  );
  const flow = defineFlow({
    name: `push-compare-cap-${from}-${count}`,
    description: `a push review of ${count} files`,
    ai: [
      ...INIT_AI,
      {
        name: "any push review",
        job: "review_push",
        prompt: /[\s\S]*/,
        reply: { findings: [] },
      },
    ],
    steps: [
      { name: STEP.served, run: (sim: Sim) => serveRepo(sim) },
      {
        name: STEP.pushed,
        async run(sim: Sim) {
          const { before, after } = sim.github.commitToDefault(
            APP_REPO,
            Object.fromEntries(names.map((name) => [name, `${name}\n`])),
            "Add notes",
          );
          outcome.before = before;
          outcome.after = after;
          if (from === "app") {
            await sim.server.deliver(
              "push",
              sim.server.payloads.push(APP_REPO, before, after),
              { deliveryId: "push-cap" },
            );
          } else {
            const { queuePush } =
              await import("../../../services/push_review.ts");
            const queued = queuePush({
              repo: APP_REPO,
              before,
              after,
              ref: "refs/heads/main",
              source: "ci",
              revision: {
                title: "",
                description: "",
                baseLabel: "main",
                producer: "remote",
                files: names.map((path) => ({
                  path,
                  previousPath: null,
                  status: "added",
                  binary: false,
                  additions: 1,
                  deletions: 0,
                  patch: `@@ -0,0 +1 @@\n+${path}`,
                })),
              },
            });
            assert.equal(queued.kind, "enqueued");
          }
          await sim.server.runJobs();

          const review = appRows<{ id: string; status: string }>(
            sim,
            "SELECT id, status FROM reviews WHERE head_sha = ?",
            after,
          )[0];
          assert.ok(review, "no push review");
          outcome.status = review.status;
          const { getPushResult } = await import("../../../store/watch.ts");
          outcome.result = getPushResult(review.id) as Result | undefined;
          outcome.compared = sim.trace.github.some((call) =>
            call.url.includes(`/compare/${before}...${after}`),
          );
          outcome.logs = appRows<{ level: string; message: string }>(
            sim,
            "SELECT l.level, l.message FROM job_logs l JOIN reviews r ON r.job_id = l.job_id WHERE r.head_sha = ?",
            after,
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

const noticeWarnings = (outcome: Outcome) =>
  outcome.result!.warnings.filter((warning) =>
    warning.message.includes(NOTICE),
  );

const noticeLogs = (outcome: Outcome) =>
  outcome.logs.filter((line) => line.message.includes(NOTICE));

test("a push review of a 300-file compare answer says the rest were not reviewed", async () => {
  const outcome = await reviewPush(300);
  assert.ok(outcome.compared, "the compare was not asked for");
  assert.equal(outcome.status, "done");
  assert.equal(outcome.result?.revision.files, 300);
  assert.equal(
    noticeWarnings(outcome).length,
    1,
    JSON.stringify(outcome.result?.warnings),
  );
  const lines = noticeLogs(outcome);
  assert.deepEqual(
    lines.map((line) => line.level),
    ["warn"],
  );
  for (const part of [
    APP_REPO,
    outcome.before.slice(0, 7),
    outcome.after.slice(0, 7),
  ]) {
    assert.ok(
      lines[0]!.message.includes(part),
      `${part}: ${lines[0]!.message}`,
    );
  }
});

test("a push review of a 299-file compare answer has no notice", async () => {
  const outcome = await reviewPush(299);
  assert.ok(outcome.compared, "the compare was not asked for");
  assert.equal(outcome.status, "done");
  assert.equal(outcome.result?.revision.files, 299);
  assert.deepEqual(outcome.result?.warnings, []);
  assert.deepEqual(noticeLogs(outcome), []);
});

test("a push review of a diff the CI step sent asks for no compare and has no notice", async () => {
  const outcome = await reviewPush(300, "ci");
  assert.equal(outcome.compared, false);
  assert.equal(outcome.status, "done");
  assert.equal(outcome.result?.revision.files, 300);
  assert.deepEqual(noticeWarnings(outcome), []);
  assert.deepEqual(noticeLogs(outcome), []);
});
