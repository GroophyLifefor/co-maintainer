/** A customer's license through its end, a renewal and a module taken out,
 * with the server running reviews at every step.
 *
 * The license file is bound to app.db the way `set --license` does it, and
 * the state is read the way `serve` reads it, at the days the product
 * decides on: day 3 after the end (the warning), the new file on day 5, the
 * renewal active with one module less, and day 40 after the second end, when
 * the product is free. A review runs after each one and each is posted: a
 * license never stops a review. Only the open modules change.
 *
 * Every check reads GitHub's reviews, the license state and app.db rows,
 * never what the model answered, so the flow passes with a real model too. */
import { DatabaseSync } from "node:sqlite";
import type { AiRule } from "../fake_ai.ts";
import { check, defineFlow, type CheckResult, type Sim } from "../flow.ts";
import type { SimPull } from "../github.ts";
import { OPENED_MATH, openPull, serveRepo } from "./app.ts";
import { INIT_AI } from "./init.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const FIRST_END = Date.parse("2028-03-01T00:00:00Z");
const SECOND_END = Date.parse("2029-03-01T00:00:00Z");

const STEP = {
  served: "serve a repository and bind a license with three modules",
  active: "the license is active and a pull request is reviewed",
  warn: "the license ended three days ago: the warning, and a review",
  renewed:
    "the renewal arrives with one module less: active again, and a review",
  free: "the renewal is not renewed: the free product after 30 days, and a review",
  again: "a new file brings a module back, and a review",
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

const FILES = { "src/math.ts": OPENED_MATH };
const dbPath = () => process.env.CM_APP_DB as string;

type Tools = {
  bind: typeof import("../../../../ee/license/bind.ts");
  sign: typeof import("../../../../ee/simulate/license_signer.ts");
};

async function tools(): Promise<Tools> {
  return {
    bind: await import("../../../../ee/license/bind.ts"),
    sign: await import("../../../../ee/simulate/license_signer.ts"),
  };
}

/** The server is stopped while the file is bound, as `set --license` runs
 * on a database no other process holds, then it starts again. */
async function withDb<T>(sim: Sim, fn: (db: DatabaseSync) => T): Promise<T> {
  await sim.server.stop();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath());
    return fn(db);
  } finally {
    try {
      db?.close();
    } finally {
      await sim.server.start();
    }
  }
}

type Seen = { step: string; status: string; modules: string[]; posted: number };

function botReviews(sim: Sim, pull: SimPull): number {
  return sim.github.reviews.filter(
    (review) =>
      review.repo === pull.repo &&
      review.number === pull.number &&
      review.user.type === "Bot",
  ).length;
}

/** Reads the state at `now`, reviews a new pull request, and keeps what both
 * showed under the step's name. */
async function seeStep(
  sim: Sim,
  step: string,
  now: number,
  title: string,
): Promise<string> {
  const { bind } = await tools();
  const keys = sim.state.keys as Parameters<typeof bind.readLicenseState>[2];
  const state = await withDb(sim, (db) => bind.readLicenseState(db, now, keys));
  const round = await openPull(sim, { title, files: FILES });
  const posted = botReviews(sim, round.pull);
  const seen = (sim.state.seen ??= []) as Seen[];
  seen.push({
    step,
    status: state.status,
    modules: [...state.modules],
    posted,
  });
  return `${state.status} · [${state.modules.join(", ")}] · #${round.pull.number} reviews posted: ${posted}`;
}

export default defineFlow({
  name: "license-renewal",
  description:
    "a license ends, warns, is renewed with one module less and is left to end: reviews run at every step and only the open modules change",
  ai: AI,
  steps: [
    {
      name: STEP.served,
      async run(sim) {
        const { bind, sign } = await tools();
        await serveRepo(sim);
        const signer = sign.makeTestSigner();
        sim.state.signer = signer;
        sim.state.keys = signer.keys;
        const first = await withDb(sim, (db) => {
          const id = bind.readInstallId(db);
          sim.state.installId = id;
          return bind.bindLicense(
            db,
            signer.sign({
              id: "lic-one",
              install_id: id,
              modules: ["sso", "rbac", "audit"],
              expires_at: sign.iso(FIRST_END),
            }),
            START,
            signer.keys,
          );
        });
        sim.state.firstBound = first.ok;
        return first.ok ? `bound · ${first.state.status}` : first.reason;
      },
    },
    {
      name: STEP.active,
      run: (sim) =>
        seeStep(
          sim,
          STEP.active,
          START + DAY,
          "Change under an active license",
        ),
    },
    {
      name: STEP.warn,
      run: (sim) =>
        seeStep(sim, STEP.warn, FIRST_END + 3 * DAY, "Change in the warning"),
    },
    {
      name: STEP.renewed,
      async run(sim) {
        const { bind, sign } = await tools();
        const signer = sim.state.signer as ReturnType<
          typeof sign.makeTestSigner
        >;
        const loaded = await withDb(sim, (db) =>
          bind.bindLicense(
            db,
            signer.sign({
              id: "lic-two",
              install_id: sim.state.installId as string,
              modules: ["sso", "rbac"],
              not_before: sign.iso(START),
              expires_at: sign.iso(SECOND_END),
            }),
            FIRST_END + 5 * DAY,
            signer.keys,
            // The renewal gives one module less, which now asks for a confirmation.
            { confirmReduction: true },
          ),
        );
        sim.state.renewalBound = loaded.ok && loaded.replaced;
        return seeStep(
          sim,
          STEP.renewed,
          FIRST_END + 6 * DAY,
          "Change after the renewal",
        );
      },
    },
    {
      name: STEP.free,
      run: (sim) =>
        seeStep(
          sim,
          STEP.free,
          SECOND_END + 31 * DAY,
          "Change in the free product",
        ),
    },
    {
      name: STEP.again,
      async run(sim) {
        const { bind, sign } = await tools();
        const signer = sim.state.signer as ReturnType<
          typeof sign.makeTestSigner
        >;
        const loaded = await withDb(sim, (db) =>
          bind.bindLicense(
            db,
            signer.sign({
              id: "lic-three",
              install_id: sim.state.installId as string,
              modules: ["sso"],
              not_before: sign.iso(SECOND_END),
              expires_at: sign.iso(SECOND_END + 365 * DAY),
            }),
            SECOND_END + 40 * DAY,
            signer.keys,
            // One module against two before, so this asks for a confirmation too.
            { confirmReduction: true },
          ),
        );
        sim.state.thirdBound = loaded.ok;
        return seeStep(
          sim,
          STEP.again,
          SECOND_END + 41 * DAY,
          "Change after the new file",
        );
      },
    },
  ],
  checks(sim): CheckResult[] {
    const seen = (sim.state.seen ?? []) as Seen[];
    const at = (step: string) => seen.find((item) => item.step === step);
    const expect = (
      step: string,
      status: string,
      modules: string[],
    ): CheckResult => {
      const item = at(step);
      return check(
        `${step}: ${status}, modules [${modules.join(", ")}]`,
        item?.status === status &&
          JSON.stringify(item.modules) === JSON.stringify(modules),
        item
          ? `${item.status} [${item.modules.join(", ")}]`
          : "step did not run",
      );
    };
    return [
      check("the first file was bound", sim.state.firstBound === true),
      check(
        "the renewal replaced the first file",
        sim.state.renewalBound === true,
      ),
      check(
        "the new file after the end was bound",
        sim.state.thirdBound === true,
      ),
      expect(STEP.active, "active", ["sso", "rbac", "audit"]),
      expect(STEP.warn, "expired-warn", ["sso", "rbac", "audit"]),
      expect(STEP.renewed, "active", ["sso", "rbac"]),
      expect(STEP.free, "free", []),
      expect(STEP.again, "active", ["sso"]),
      check(
        "a review was posted at every step, whatever the license state",
        seen.length === 5 && seen.every((item) => item.posted === 1),
        seen.map((item) => `${item.status}:${item.posted}`).join(", "),
      ),
    ];
  },
});
