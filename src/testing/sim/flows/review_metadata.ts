/** The `reviewMetadata` setting, on the review the App posts: every line by
 * default, only the chosen ones, or no block. A review without its Activity
 * line is still the App's own, so a new database does not review the head a
 * second time.
 *
 * Every check reads GitHub's reviews, never what the model said. */
import { DatabaseSync } from "node:sqlite";
import type { AiRule } from "../fake_ai.ts";
import { check, defineFlow, type CheckResult, type Sim } from "../flow.ts";
import type { SimPull } from "../github.ts";
import { APP_REPO, OPENED_MATH, deliverOpened, serveRepo } from "./app.ts";
import { INIT_AI } from "./init.ts";

const STEP = {
  served: "serve a repository with guides",
  whole: "a review with the default setting",
  chosen: "a review with chosen lines",
  hidden: "a review with the block hidden",
  forgotten: "the same head after the database forgot the review",
};

const AI: AiRule[] = [
  ...INIT_AI,
  {
    name: "any review",
    job: "review_pull_request",
    prompt: /[\s\S]*/,
    reply: { findings: [] },
  },
];

const botReviews = (sim: Sim, number: number) =>
  sim.github.reviews.filter(
    (review) =>
      review.repo === APP_REPO &&
      review.number === number &&
      review.user.type === "Bot",
  );

async function reviewOfNewPull(sim: Sim, title: string): Promise<string> {
  const pull = sim.github.openPull(APP_REPO, {
    title,
    files: { "src/math.ts": OPENED_MATH },
  });
  sim.state.pull = pull;
  await deliverOpened(sim, pull);
  return String(botReviews(sim, pull.number).at(-1)?.body ?? "");
}

function checks(sim: Sim): CheckResult[] {
  const body = (name: string) => String(sim.state[name] ?? "");
  const listed = (text: string) =>
    [...text.matchAll(/^- ([^:\n]+):/gm)].map((match) => match[1]).join(", ");
  return [
    check(
      "by default the block carries every line and no hidden marker",
      listed(body("whole")) ===
        "Activity, co-maintainer version, Model, Duration, Coverage" &&
        !body("whole").includes("<!--"),
      listed(body("whole")),
    ),
    check(
      "chosen lines are the only ones posted",
      listed(body("chosen")) === "Duration, Coverage",
      listed(body("chosen")),
    ),
    check(
      "a hidden block leaves no Metadata section",
      body("hidden").startsWith("No actionable findings.") &&
        !body("hidden").includes("<summary>Metadata</summary>") &&
        listed(body("hidden")) === "",
      body("hidden").slice(0, 80),
    ),
    check(
      "a review with a hidden block is still known as the App's own",
      sim.state.afterForgotten === 1,
      `${String(sim.state.afterForgotten)} reviews`,
    ),
  ];
}

export default defineFlow({
  name: "review-metadata",
  description:
    "the reviewMetadata setting shows every line, the chosen ones or no block on the posted review",
  ai: AI,
  steps: [
    {
      name: STEP.served,
      async run(sim) {
        await serveRepo(sim);
        return `${APP_REPO} · guides built`;
      },
    },
    {
      name: STEP.whole,
      async run(sim) {
        sim.state.whole = await reviewOfNewPull(sim, "Add divide");
        return "posted";
      },
    },
    {
      name: STEP.chosen,
      async run(sim) {
        sim.world.writeConfig({ reviewMetadata: "duration,coverage" });
        sim.state.chosen = await reviewOfNewPull(sim, "Add average");
        return "posted";
      },
    },
    {
      name: STEP.hidden,
      async run(sim) {
        sim.world.writeConfig({ reviewMetadata: "none" });
        sim.state.hidden = await reviewOfNewPull(sim, "Add median");
        return "posted";
      },
    },
    {
      name: STEP.forgotten,
      async run(sim) {
        const pull = sim.state.pull as SimPull;
        const database = new DatabaseSync(sim.paths.appDb);
        try {
          database
            .prepare("UPDATE reviews SET head_sha = ? WHERE pr_number = ?")
            .run("0".repeat(40), pull.number);
        } finally {
          database.close();
        }
        await sim.server.deliver(
          "pull_request",
          sim.server.payloads.pullRequest(pull, "synchronize"),
          { deliveryId: "metadata-sync" },
        );
        await sim.server.runJobs();
        sim.state.afterForgotten = botReviews(sim, pull.number).length;
        return `${String(sim.state.afterForgotten)} reviews`;
      },
    },
  ],
  checks,
});
