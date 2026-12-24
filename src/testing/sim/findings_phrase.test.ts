/** The App review with a blocking finding whose body says "No actionable
 * findings": the finding is posted and the commit is not approved. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { finding } from "./fake_ai.ts";
import { check, defineFlow, runFlow } from "./flow.ts";
import {
  APP_REPO,
  OPENED_MATH,
  openPull,
  serveRepo,
  writesIn,
} from "./flows/app.ts";
import { INIT_AI } from "./flows/init.ts";

const BODY =
  "There are no actionable findings in the tests, but divide returns Infinity when b is 0.";
const REVIEW = "review a pull request";

const flow = defineFlow({
  name: "findings-phrase",
  description: "a finding that says the empty-review phrase is still posted",
  ai: [
    ...INIT_AI,
    {
      name: "one blocking finding",
      job: "review_pull_request",
      reply: {
        findings: [
          finding({
            path: "src/math.ts",
            line: 10,
            severity: "P1",
            blocking: true,
            title: "divide does not guard a zero divisor",
            body: BODY,
          }),
        ],
      },
    },
  ],
  steps: [
    { name: "serve a repository", run: (sim) => serveRepo(sim) },
    {
      name: REVIEW,
      async run(sim) {
        await openPull(sim, {
          title: "Add divide and average",
          files: { "src/math.ts": OPENED_MATH },
        });
      },
    },
  ],
  checks(sim) {
    const writes = writesIn(sim, REVIEW);
    const events = writes
      .filter((write) => /\/reviews$/.test(write.path))
      .map((write) => String((write.body as { event?: unknown }).event ?? ""));
    const posted = JSON.stringify(writes.map((write) => write.body));
    return [
      check(
        "the finding is posted",
        posted.includes(BODY),
        `${APP_REPO} · ${writes.map((write) => write.path).join(", ")}`,
      ),
      check(
        "the commit is not approved",
        events.length > 0 && !events.includes("APPROVE"),
        events.join(", ") || "no review",
      ),
    ];
  },
});

test("a blocking finding that says the phrase is posted, not approved", async () => {
  const result = await runFlow(
    flow,
    {
      mode: "fake",
      provider: "openrouter",
      lowModel: "simulate/low",
      highModel: "simulate/high",
      origin: performance.now(),
    },
    { step() {}, check() {}, score() {} },
  );
  assert.deepEqual(
    result.steps.filter((step) => !step.ok),
    [],
  );
  assert.deepEqual(
    result.checks.filter((entry) => !entry.ok),
    [],
  );
});
