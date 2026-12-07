/** An enterprise license ends and the installation falls back to free.
 *
 * A customer binds a license with sso, rbac and audit, and the modules open.
 * The license ends and is not renewed. Thirty days later the state is free:
 * the module registry closes every module, the rows the customer's reviews
 * left stay as they were, and a pull request opened on GitHub afterwards is
 * still reviewed. Nothing here asks the free product to stop.
 *
 * The license clock is the `now` the state is worked out for, so the flow does
 * not wait. Every check reads GitHub's reviews, app.db rows and the registry,
 * never what the model said, so it passes with a real model too. */
import { type AiRule, finding } from "../fake_ai.ts";
import { check, defineFlow, type CheckResult, type Sim } from "../flow.ts";
import type { SimPull } from "../github.ts";
import { OPENED_MATH, appRows, openPull, serveRepo } from "./app.ts";
import { INIT_AI } from "./init.ts";
import { createModuleRegistry } from "../../../../ee/license/gate.ts";
import {
  bindLicense,
  readInstallId,
  readLicenseState,
} from "../../../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../../../ee/simulate/license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");
const MODULES = ["sso", "rbac", "audit"];

const STEP = {
  served:
    "serve a repository, then review a pull request on the licensed product",
  bound: "an enterprise license is bound and its modules open",
  fell: "the license ended 31 days ago, the state is free and the modules close",
  after: "a pull request opened on GitHub after the fall is reviewed",
};

const AI: AiRule[] = [
  ...INIT_AI,
  {
    name: "any review",
    job: "review_pull_request",
    prompt: /[\s\S]*/,
    reply: {
      json: {
        findings: [
          finding({
            path: "src/math.ts",
            line: 1,
            title: "the divide helper has no zero guard",
            body: "A zero divisor returns Infinity.",
          }),
        ],
      },
    },
  },
];

const signer = makeTestSigner();
const registry = createModuleRegistry();
for (const name of MODULES) registry.declare(name, { register() {} });

const botReviews = (sim: Sim, pull: SimPull) =>
  sim.github.reviews.filter(
    (review) =>
      review.repo === pull.repo &&
      review.number === pull.number &&
      review.user.type === "Bot",
  ).length;

const dataRows = (sim: Sim) => ({
  reviews: appRows(sim, "SELECT * FROM reviews ORDER BY id"),
  findings: appRows(sim, "SELECT * FROM findings ORDER BY id"),
});

async function appDb() {
  const { getAppDb } = await import("../../../store/app_db.ts");
  return getAppDb();
}

function checks(sim: Sim): CheckResult[] {
  const s = sim.state as Record<string, any>;
  return [
    check(
      "the bound license opens its modules",
      JSON.stringify(s.openBefore) === JSON.stringify([...MODULES].sort()),
      `open: ${(s.openBefore as string[]).join(", ")}`,
    ),
    check(
      "on day 31 after the end the state is free and no module stays open",
      s.freeStatus === "free" && (s.openAfter as string[]).length === 0,
      `${s.freeStatus} · open: ${(s.openAfter as string[]).join(", ") || "none"}`,
    ),
    check(
      "the review rows and findings from before the fall are the same rows after it",
      s.rowsBefore.reviews.length >= 1 &&
        s.rowsBefore.findings.length >= 1 &&
        JSON.stringify(s.rowsBefore) === JSON.stringify(s.rowsAfterFall),
      `${s.rowsBefore.reviews.length} reviews, ${s.rowsBefore.findings.length} findings`,
    ),
    check(
      "the first review had reached GitHub before the fall",
      s.firstReviews >= 1,
      `${s.firstReviews} reviews`,
    ),
    check(
      "a pull request opened on GitHub after the fall is reviewed",
      s.secondReviews >= 1,
      `${s.secondReviews} reviews`,
    ),
    check(
      "the free product asked for nothing: every write after the fall is part of a review",
      (s.afterWrites as string[]).every((path) =>
        /\/(pulls|issues|check-runs|statuses|git|commits|contents)/.test(path),
      ),
      `${(s.afterWrites as string[]).length} writes`,
    ),
  ];
}

export default defineFlow({
  name: "license-free-fall",
  description:
    "an enterprise license ends and is not renewed: the modules close, the customer's rows stay and GitHub reviews go on",
  ai: AI,
  steps: [
    {
      name: STEP.served,
      async run(sim) {
        await serveRepo(sim);
        const round = await openPull(sim, {
          title: "Add divide and average",
          files: { "src/math.ts": OPENED_MATH },
        });
        sim.state.first = round.pull;
        sim.state.firstReviews = botReviews(sim, round.pull);
        sim.state.rowsBefore = dataRows(sim);
        return `${botReviews(sim, round.pull)} reviews`;
      },
    },
    {
      name: STEP.bound,
      async run(sim) {
        const db = await appDb();
        const file = signer.sign({
          install_id: readInstallId(db),
          modules: MODULES,
          expires_at: iso(END),
        });
        const result = bindLicense(db, file, START, signer.keys);
        if (!result.ok) throw new Error(`bind refused: ${result.reason}`);
        registry.sync(readLicenseState(db, START + DAY, signer.keys));
        sim.state.openBefore = registry.open();
        return `open: ${registry.open().join(", ")}`;
      },
    },
    {
      name: STEP.fell,
      async run(sim) {
        const db = await appDb();
        const state = readLicenseState(db, END + 31 * DAY, signer.keys);
        registry.sync(state);
        sim.state.freeStatus = state.status;
        sim.state.openAfter = registry.open();
        sim.state.rowsAfterFall = dataRows(sim);
        return `${state.status} · open: ${registry.open().join(", ") || "none"}`;
      },
    },
    {
      name: STEP.after,
      async run(sim) {
        const before = sim.github.writes.length;
        const round = await openPull(sim, {
          title: "Add median",
          files: { "src/math.ts": `${OPENED_MATH}\nexport const unit = 1;\n` },
        });
        sim.state.secondReviews = botReviews(sim, round.pull);
        sim.state.afterWrites = sim.github.writes
          .slice(before)
          .map((write) => write.path);
        return `${botReviews(sim, round.pull)} reviews`;
      },
    },
  ],
  checks,
});
