/** Pins what the Usage page says, section by section: every text, link and
 * number of a range with data, and of an empty one. */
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

/** The page's own part as one line per text or link, markup left out. */
async function lines(data: Stats): Promise<string> {
  const html = await renderAnalytics("ada", { range: "7d" }, data).text();
  return html
    .slice(html.indexOf('<div class="ds">'), html.indexOf("<script>\ndocument"))
    .replace(/<svg[\s\S]*?<\/svg>/g, "")
    .replace(/<[^>]*?(?:href|title|aria-label)="([^"]*)"[^>]*>/g, "\n[$1]\n")
    .replace(/<[^>]*>/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("|");
}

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

test("a range with data says the same in every section", async () => {
  await withData(async () => {
    activateRepo("acme/widgets", 1);
    insertJob({ id: "job-1", type: "review", repo: "acme/widgets" });
    setJobStatus("job-1", "failed", { error: "model timed out" });
    assert.equal(await lines(full), FULL);
  });
});

test("an empty range shows each section's empty state", async () => {
  await withData(async () => {
    assert.equal(await lines(empty), EMPTY);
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

const FULL =
  "Usage|Last 7 days|[Period]|[/usage?range=7d]|7 days|[/usage?range=30d]|30 days|[/usage?range=90d]|90 days|Repository|All repositories|acme/widgets|Author|All authors|ada|Filter|[/usage/export.csv?range=7d]|Export CSV|Spent|$8.80|1.5K tokens · 1.2K in and 300 out ·|+25% vs previous 7 days|Reviews|4|2 pull requests ·|[/activity?status=failed&amp;settled=1&amp;kind=review&amp;from=2026-01-01]|1 failed attempt|· 1 not posted|[/findings?state=all&amp;days=7]|Findings|4|-10% vs previous 7 days|Avg. review|7s|Cost per day|Busiest day was Jan 3 at $2.00 · 1 review with unknown cost. Days without a job show no bar.|[Cost per day, Jan 1 to Jan 3]|[Jan 1 $1.00 over 1 review]|[Jan 2 $0.00 over 0 reviews]|[Jan 3 $2.00 · 1 review with unknown cost over 2 reviews]|Jan 1|Jan 2|Jan 3|Days with a cost (2)|Jan 3|$2.00 · 1 review with unknown cost|Jan 1|$1.00|By model|Model|Reviews|Tokens|Cost|m-0|5s average · $0.50 per review|1|100 in|20 out|$1.00|$0.50 per review|m-1|5s average · unknown per review|2|100 in|20 out|unknown|1 review with unknown cost|unknown per review|m-2|5s average · $0.00 per review|3|100 in|20 out|$0.00|$0.00 per review|Findings by severity|Severity|Findings|Share|Posted|Raised again|[/findings?severity=P1&amp;state=all&amp;days=7]|[P1]|High|[/findings?severity=P1&amp;state=all&amp;days=7]|1|25%|1|0|[/findings?severity=P2&amp;state=all&amp;days=7]|[P2]|Medium|[/findings?severity=P2&amp;state=all&amp;days=7]|3|75%|2|1|By kind|Kind|Runs|Cost|init / sync|2|$1.00|Replies to comments|2|$2.00|Watch comments|3|$3.00|Pull request reviews|1|$0.00|Not posted reviews|2|$0.10|Failed review attempts|3|$0.20|Stopped reviews|4|$0.30|Running now|5|$0.40|Push reviews|6|$0.50|Remote reviews from the CLI|7|$0.60|Local and pull request reviews from the CLI|8|$0.70|By repository|Repository|Pull requests|Findings|Per pull request|Tokens|Average review|Cost|[/repos/acme/widgets]|[/repos/acme/widgets]|acme/widgets|2|3|1.5|120|5s|$1.00|acme/gone|Not on the dashboard|0|3|0|120|5s|$1.00|By remote token|Reviews run with co-maintainer review --remote.|Token|Reviews|Findings|Cost|laptop|1|2|$0.50|Worth a look|Failures of the last 7 days that nobody dismissed.|acme/widgets|: review failed|model timed out|[/activity/job-1]|See why|Dismiss";
const EMPTY =
  "Usage|Last 7 days|[Period]|[/usage?range=7d]|7 days|[/usage?range=30d]|30 days|[/usage?range=90d]|90 days|Repository|All repositories|acme/widgets|Author|All authors|ada|Filter|[/usage/export.csv?range=7d]|Export CSV|Spent|$0.00|1.5K tokens · 1.2K in and 300 out|Reviews|4|2 pull requests|[/findings?state=all&amp;days=7]|Findings|0|Avg. review|7s|Cost per day|No spend in this range|By model|No models yet|Each review records the model that wrote it.|Findings by severity|No findings yet|Severity shows how much of the noise matters.|By kind|Kind|Runs|Cost|Pull request reviews|0|$0.00|Not posted reviews|0|$0.00|Failed review attempts|0|$0.00|Stopped reviews|0|$0.00|Push reviews|0|$0.00|Remote reviews from the CLI|0|$0.00|Local and pull request reviews from the CLI|0|$0.00|By repository|No usage yet|Cost and findings show up after reviews run.|By remote token|Reviews run with co-maintainer review --remote.|No remote reviews yet|Usage from|[/settings/remote]|CLI tokens|appears here.|Worth a look|Failures of the last 7 days that nobody dismissed.|Nothing stands out|Failed jobs will be listed here.";
