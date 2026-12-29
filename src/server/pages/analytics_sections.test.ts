/** Pins the Usage page's HTML for a range with data and for an empty one. */
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openAppDb, closeAppDb } from "../../store/app_db.ts";
import { activateRepo } from "../../store/repos.ts";
import { insertJob, setJobStatus } from "../../store/jobs.ts";
import { withIsolatedHome } from "../../testing/isolated_home.ts";
import type { statsForRange } from "../../services/dashboard.ts";
import { renderAnalytics } from "./analytics.ts";

type Stats = ReturnType<typeof statsForRange>;

const spend = (cost: number, unknownCount = 0) => ({
  cost,
  knownCount: cost > 0 ? 2 : 0,
  unknownCount,
  byokUsd: 0,
  byokKnownCount: 0,
  byokUnknownCount: 0,
});

const KINDS = [
  "posted",
  "not_posted",
  "failed",
  "canceled",
  "running",
  "push",
  "cli",
  "local",
] as const;

const full = {
  days: 7,
  since: "2026-01-01T00:00:00.000Z",
  choices: { repos: ["acme/widgets"], authors: ["ada"] },
  totals: {
    ...spend(3, 1),
    pullRequests: 2,
    completed: 4,
    failed: 1,
    notPosted: 1,
    tokensIn: 1200,
    tokensOut: 300,
    avgDurationMs: 7000,
  },
  change: { cost: 25, findings: -10 },
  byKind: KINDS.map((kind, i) => ({ kind, runs: i + 1, ...spend(i / 10) })),
  aiByKind: (["knowledge", "reply", "watch"] as const).map((kind, i) => ({
    kind,
    runs: i + 1,
    ...spend(i + 1),
  })),
  setupRuns: 2,
  byRepo: ["acme/widgets", "acme/gone"].map((repo, i) => ({
    repo,
    pullRequests: i ? 0 : 2,
    findings: 3,
    tokensIn: 100,
    tokensOut: 20,
    avgDurationMs: 5000,
    ...spend(1),
  })),
  byModel: [spend(1), spend(0, 1), spend(0)].map((cost, i) => ({
    model: `m-${i}`,
    reviews: i + 1,
    tokensIn: 100,
    tokensOut: 20,
    avgDurationMs: 5000,
    ...cost,
  })),
  byRemoteToken: [
    { tokenName: "laptop", reviews: 1, findings: 2, ...spend(0.5) },
    { tokenName: "ci", reviews: 3, findings: 0, ...spend(0, 1) },
  ],
  bySeverity: [
    { severity: "P1", findings: 1, posted: 1, repeats: 0 },
    { severity: "P2", findings: 3, posted: 2, repeats: 1 },
  ],
  byDay: [
    { day: "2026-01-01", reviews: 1, findings: 1, ...spend(1) },
    { day: "2026-01-02", reviews: 0, findings: 0, ...spend(0) },
    { day: "2026-01-03", reviews: 2, findings: 3, ...spend(2, 1) },
  ],
} as unknown as Stats;

const empty = {
  ...full,
  totals: { ...full.totals, failed: 0, notPosted: 0 },
  change: {},
  byKind: KINDS.map((kind) => ({ kind, runs: 0, ...spend(0) })),
  aiByKind: undefined,
  setupRuns: undefined,
  byRepo: [],
  byModel: [],
  byRemoteToken: [],
  bySeverity: [],
  byDay: [],
} as unknown as Stats;

/** The page's own part exactly as served: every tag, class, the chart and
 * the page script. The shell around it is left out. */
async function page(data: Stats): Promise<string> {
  const html = await renderAnalytics("ada", { range: "7d" }, data).text();
  const from = html.indexOf('<div class="ds">');
  const to = html.indexOf("</script>", html.indexOf("<script>\ndocument"));
  assert.ok(from >= 0 && to > from);
  return html.slice(from, to + "</script>".length) + "\n";
}

const expected = (name: "full" | "empty") =>
  readFileSync(new URL(`./analytics_${name}.expected.xml`, import.meta.url), {
    encoding: "utf8",
  });

async function withData(fn: () => Promise<void>): Promise<void> {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await fn();
    } finally {
      await closeAppDb();
    }
  });
}

test("a range with data renders the same HTML", async () => {
  await withData(async () => {
    activateRepo("acme/widgets", 1);
    insertJob({ id: "job-1", type: "review", repo: "acme/widgets" });
    setJobStatus("job-1", "failed", { error: "model timed out" });
    assert.equal(await page(full), expected("full"));
  });
});

test("an empty range renders each section's empty state", async () => {
  await withData(async () => {
    assert.equal(await page(empty), expected("empty"));
  });
});

test("a range without a review kind still fails to render", async () => {
  await withData(async () => {
    assert.throws(
      () => renderAnalytics("ada", { range: "7d" }, { ...full, byKind: [] }),
      TypeError,
    );
  });
});
