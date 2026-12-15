/** A pull request reviewed by the real server with a license bound: a staging
 * license sends 0 writes to GitHub and the review shows in the dashboard, an
 * enterprise license on the same flow writes. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicKeys } from "../../../../ee/license/format.ts";
import { bindLicense, readInstallId } from "../../../../ee/license/bind.ts";
import { useLicenseKeysForTest } from "../../../services/app_access.ts";
import { APP_REPO, appRows, openPull, serveRepo } from "./app.ts";
import { INIT_AI } from "./init.ts";
import { check, defineFlow, runFlow } from "../flow.ts";
import type { Printer, RunSettings, Sim } from "../flow.ts";
import { iso, makeTestSigner } from "../../../../ee/simulate/license_signer.ts";

const quiet: Printer = {
  step() {},
  check(c: unknown) {
    if (process.env.SHOWCHK) console.log(JSON.stringify(c));
  },
  score() {},
};
const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

async function page(path: string, licenseKeys?: PublicKeys): Promise<string> {
  const { handlePageRequest } = await import("../../../server/pages/router.ts");
  const { memoryPasswordStore, createSession } =
    await import("../../../server/auth.ts");
  const { token } = await createSession();
  const response = await handlePageRequest(
    new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    {
      passwordStore: memoryPasswordStore("sim-password-1234"),
      authOverrides: {},
      licenseKeys,
    },
    "127.0.0.1",
  );
  return response ? await response.text() : "";
}

function flow(kind: "staging" | "enterprise") {
  return defineFlow({
    name: `${kind}-license-review`,
    description: `a pull request reviewed with a ${kind} license`,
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
        name: `bind a ${kind} license, serve a repository`,
        async run(sim: Sim) {
          await serveRepo(sim);
          const signer = makeTestSigner();
          useLicenseKeysForTest(signer.keys);
          sim.state.keys = signer.keys;
          const { getAppDb } = await import("../../../store/app_db.ts");
          const db = getAppDb();
          const file = signer.sign({
            install_id: readInstallId(db),
            kind,
            // the audit page opens only with the audit module
            modules: ["audit"],
            not_before: iso(Date.now() - 86_400_000),
            expires_at: iso(Date.now() + 365 * 86_400_000),
          });
          assert.ok(bindLicense(db, file, Date.now(), signer.keys).ok);
          return kind;
        },
      },
      {
        name: "a pull request opens and is reviewed",
        async run(sim: Sim) {
          const before = sim.github.writes.length;
          const round = await openPull(sim, {
            title: "Add note",
            files: { "docs/n.md": "# n\n" },
          });
          sim.state.writes = sim.github.writes.slice(before).length;
          sim.state.pr = round.pull.number;
          const activity = await page("/activity");
          sim.state.onDashboard =
            activity.includes(APP_REPO) &&
            activity.includes(`#${round.pull.number}`);
          sim.state.audited = (
            await page("/settings/audit", sim.state.keys as PublicKeys)
          ).includes("not sent to GitHub");
          return `${String(sim.state.writes)} writes`;
        },
      },
    ],
    checks(sim: Sim) {
      const writes = sim.state.writes as number;
      return [
        check(
          kind === "staging"
            ? "0 writes reached GitHub"
            : "the review wrote to GitHub",
          kind === "staging" ? writes === 0 : writes > 0,
          `${writes} writes`,
        ),
        check(
          "the review shows in the dashboard activity page",
          sim.state.onDashboard === true,
          `onDashboard=${String(sim.state.onDashboard)}`,
        ),
        check(
          kind === "staging"
            ? "the audit page lists the blocked writes"
            : "the audit page lists none",
          sim.state.audited === (kind === "staging"),
          `audited=${String(sim.state.audited)}`,
        ),
        check(
          "the review is stored",
          appRows<{ n: number }>(
            sim,
            "SELECT COUNT(*) AS n FROM reviews WHERE repo = ?",
            APP_REPO,
          )[0]!.n === 1,
          "reviews row",
        ),
      ];
    },
  });
}

for (const kind of ["staging", "enterprise"] as const) {
  test(`${kind} license: review flow on the real server`, async () => {
    try {
      const result = await runFlow(flow(kind), settings(), quiet);
      const failed = [
        ...result.steps.filter((s) => !s.ok),
        ...result.checks.filter((c) => !c.ok),
      ];
      assert.deepEqual(failed, []);
    } finally {
      useLicenseKeysForTest(undefined);
    }
  });
}
