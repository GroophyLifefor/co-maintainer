/** The probe estimate counts what `init` reads (the PR window, not every
 * pull request), adds the GitHub calls and the hourly quota, offers a faster
 * window when the run is over 30 minutes, and prints all of it with colors
 * only on a terminal. */
import { test } from "node:test";
import { estimateGithub } from "../ai/estimate.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { type ProbePlan, pullRequestsInWindow, reviewable } from "./probe.ts";
import { buildProbeJson } from "../cli/command_json.ts";
import { estimateProbe, FASTER_TARGET_SECONDS } from "./probe_estimate.ts";
import {
  duration,
  estimateSummary,
  money,
  renderProbe,
  wantsColor,
} from "./probe_render.ts";

isolateTestFile();

const NOW = Date.parse("2026-11-19T12:00:00Z");
const DAY = 24 * 60 * 60 * 1_000;

/** `total` pull requests, one every `everyDays` days back from now. */
function updatedDates(total: number, everyDays: number): string[] {
  return Array.from({ length: total }, (_, index) =>
    new Date(Date.now() - index * everyDays * DAY).toISOString(),
  );
}

function bigPlan(overrides: Partial<ProbePlan> = {}): ProbePlan {
  const recommendation = [
    "--include-codebase",
    "--include-pull-requests",
    "--include-pull-request-changes",
    "--include-commit-history",
    "--include-how-repo-works",
    "--max-pull-request-change-lines=900",
    "--max-pr-months=24",
    "--max-commits=3200",
  ];
  return {
    analysis: {
      includePullRequests: true,
      includePullRequestChanges: true,
      includeCommitHistory: true,
      maxPrMonths: 24,
      maxCommits: 3200,
      maxPullRequestChangeLines: 900,
      reasons: [],
      report: {
        pullRequests: 6000,
        sampledPullRequests: 72,
        commits: 16000,
        usefulCommits: 12700,
      },
    },
    recommendation,
    command: ["co-maintainer", "init", "acme/big", ...recommendation].join(" "),
    report: { repo: "acme/big" },
    // 6000 pull requests, one every 9 hours: about 1950 in 24 months.
    pullUpdatedAt: updatedDates(6000, 0.375),
    changeShare: 0.9,
    reviewSample: [],
    github: {
      calls: 300,
      restCalls: 138,
      graphqlCalls: 162,
      secondsPerCall: 0.3,
      quota: {
        limit: 5000,
        remaining: 4800,
        resetAt: Date.now() + 40 * 60_000,
      },
    },
    ...overrides,
  };
}

const OPTIONS = {
  repo: "acme/big",
  ai: "none",
  ghConcurrent: 1,
  aiConcurrent: 3,
};

test("probe estimate: the window counts what init reads, not every pull request", () => {
  const dates = updatedDates(100, 30); // one a month for 100 months
  const inWindow = pullRequestsInWindow(dates, 24);
  if (inWindow < 23 || inWindow > 25) throw new Error(`24 months: ${inWindow}`);
  if (pullRequestsInWindow(dates, undefined) !== 100) {
    throw new Error("no window is every pull request");
  }
});

test("probe estimate: bots, drafts and empty diffs are not reviewed", () => {
  const base = {
    additions: 10,
    deletions: 2,
    user: { login: "dev", type: "User" },
  };
  if (!reviewable(base)) throw new Error("a person's PR is reviewed");
  if (reviewable({ ...base, user: { login: "renovate[bot]", type: "User" } })) {
    throw new Error("a [bot] login is skipped");
  }
  if (reviewable({ ...base, user: { login: "x", type: "Bot" } })) {
    throw new Error("a Bot type is skipped");
  }
  if (reviewable({ ...base, draft: true }))
    throw new Error("a draft is skipped");
  if (reviewable({ ...base, additions: 0, deletions: 0 })) {
    throw new Error("an empty diff is skipped");
  }
});

test("probe estimate: GitHub calls past the quota wait for the reset", () => {
  const quota = { limit: 5000, remaining: 100, resetAt: NOW + 30 * 60_000 };
  const fits = estimateGithub({
    pullRequests: 10,
    includeChanges: true,
    changeShare: 1,
    includeCodebase: false,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 0.1,
    quota,
    now: NOW,
  });
  // metadata + 10 diffs, and a GraphQL count and one listing page
  if (fits.calls !== 13) throw new Error(`calls: ${fits.calls}`);
  if (fits.quotaWaitSeconds !== 0) throw new Error("11 REST calls fit in 100");
  const over = estimateGithub({
    pullRequests: 1000,
    includeChanges: true,
    changeShare: 1,
    includeCodebase: true,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 0.1,
    quota,
    now: NOW,
  });
  // The calls cannot finish before the reset, so the rest of that is waiting.
  if (over.quotaWaitSeconds !== 30 * 60 - over.callSeconds) {
    throw new Error(`one reset: ${over.quotaWaitSeconds}`);
  }
  // 6,000 diffs are more than the 100 left and the next hour's 5,000.
  const twoHours = estimateGithub({
    pullRequests: 6000,
    includeChanges: true,
    changeShare: 1,
    includeCodebase: false,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 0.1,
    quota,
    now: NOW,
  });
  if (twoHours.quotaWaitSeconds !== 30 * 60 + 3600 - twoHours.callSeconds) {
    throw new Error(`reset plus an hour: ${twoHours.quotaWaitSeconds}`);
  }
  // Calls slow enough to outlast the reset never wait for it.
  const slow = estimateGithub({
    pullRequests: 2000,
    includeChanges: true,
    changeShare: 1,
    includeCodebase: false,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 1,
    quota,
    now: NOW,
  });
  if (slow.quotaWaitSeconds !== 0) {
    throw new Error(`slow calls waited: ${slow.quotaWaitSeconds}`);
  }
});

test("probe estimate: an empty PR window still costs the listing page", () => {
  const empty = estimateGithub({
    includePullRequests: true,
    pullRequests: 0,
    includeChanges: true,
    changeShare: 1,
    includeCodebase: false,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 0.1,
  });
  // metadata, the count, and the one listing page that shows the window is
  // empty
  if (empty.calls !== 3) throw new Error(`calls: ${empty.calls}`);
  const off = estimateGithub({
    includePullRequests: false,
    pullRequests: 0,
    includeChanges: false,
    changeShare: 1,
    includeCodebase: false,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 0.1,
  });
  if (off.calls !== 1) throw new Error(`off calls: ${off.calls}`);
});

test("probe estimate: a run over 30 minutes gets a shorter, faster window", async () => {
  const estimate = await estimateProbe(bigPlan(), OPTIONS);
  const { recommended, faster } = estimate;
  if (recommended.pullRequests > 2000 || recommended.pullRequests < 1900) {
    throw new Error(`window: ${recommended.pullRequests}`);
  }
  if (!(recommended.seconds[1] > FASTER_TARGET_SECONDS)) {
    throw new Error(`recommended: ${recommended.seconds}`);
  }
  if (!faster) throw new Error("expected a faster option");
  if (!(faster.seconds[1] < recommended.seconds[1])) {
    throw new Error(`faster: ${faster.seconds} vs ${recommended.seconds}`);
  }
  if (!faster.maxPrMonths || faster.maxPrMonths >= 24) {
    throw new Error(`faster months: ${faster.maxPrMonths}`);
  }
  if (!faster.maxCommits || faster.maxCommits >= 3200) {
    throw new Error(`faster commits: ${faster.maxCommits}`);
  }
  if (
    !faster.command.includes(`--max-pr-months=${faster.maxPrMonths}`) ||
    faster.command.includes("--max-pr-months=24")
  ) {
    throw new Error(`faster command: ${faster.command}`);
  }
  if (!estimate.modelsMissing) throw new Error("no models were given");
});

test("probe estimate: the first window that fits in 30 minutes wins", async () => {
  // With 4 GitHub calls at once a 6 month window fits, the 12 month one
  // does not.
  const plan = bigPlan();
  const estimate = await estimateProbe(plan, { ...OPTIONS, ghConcurrent: 4 });
  const faster = estimate.faster;
  if (!faster) throw new Error("expected a faster option");
  if (!(faster.seconds[1] <= FASTER_TARGET_SECONDS)) {
    throw new Error(`faster: ${faster.seconds} (${faster.maxPrMonths} months)`);
  }
});

test("probe estimate: a run under 30 minutes has no faster option", async () => {
  const plan = bigPlan({ pullUpdatedAt: updatedDates(40, 7) });
  const estimate = await estimateProbe(plan, OPTIONS);
  if (estimate.faster) throw new Error("no faster option for a short run");
});

test("probe output: colors only when asked, commands whole and copyable", async () => {
  const plan = bigPlan();
  const estimate = await estimateProbe(plan, OPTIONS);
  const input = { repo: "acme/big", plan, estimate, ai: "none" };
  const plain = renderProbe({ ...input, color: false });
  if (plain.includes("\x1b[")) throw new Error("plain output has escapes");
  const lines = plain.split("\n");
  const commands = lines.filter((line) =>
    line.trim().startsWith("co-maintainer init acme/big"),
  );
  if (commands.length !== 2) throw new Error(`commands:\n${plain}`);
  for (const line of commands) {
    if (!line.startsWith("       co-maintainer")) {
      throw new Error(`a command is indented 7 spaces: "${line}"`);
    }
  }
  if (
    !plain.includes(
      "--ai=openrouter --token=<openrouter-key> --low-model=<id> --high-model=<id>",
    )
  ) {
    throw new Error("the model warning is missing the whole flag set");
  }
  if (!plain.includes("no dollar figure")) {
    throw new Error("the cost line does not say why there is no dollar figure");
  }
  if (plain.includes("cm-dx-lab")) throw new Error("internal name in output");
  if (!plain.includes("◆ faster"))
    throw new Error("the faster option is missing");
  if (!plain.includes("typical job sizes measured on a sample repository")) {
    throw new Error("the basis line does not say where the figures come from");
  }
  if (
    !plain.includes("the probe itself made 300 calls (138 REST, 162 GraphQL)")
  ) {
    throw new Error(
      `the github line leaves out the probe's own calls:\n${plain}`,
    );
  }
  if (!plain.includes("basis: calibration (")) {
    throw new Error("the text basis does not carry the JSON label");
  }
  const json = JSON.parse(
    buildProbeJson({
      repo: "acme/big",
      recommended: "x",
      research: {
        pullRequests: 1,
        sampledPullRequests: 1,
        commits: 1,
        usefulCommits: 1,
        maxPrMonths: null,
        maxCommits: null,
        maxPullRequestChangeLines: null,
        reasons: [],
      },
      estimate: estimate.recommended.ai,
      costNote: "",
      probe: estimate,
      durationMs: 1,
    }),
  );
  if (json.estimate.basis !== "calibration") {
    throw new Error(`json basis: ${json.estimate.basis}`);
  }
  if (!plain.includes(`basis: ${json.estimate.basisNote},`)) {
    throw new Error(`text and JSON basis differ: ${json.estimate.basisNote}`);
  }
  if (json.estimate.probeCalls.rest !== 138) {
    throw new Error(`probeCalls: ${JSON.stringify(json.estimate.probeCalls)}`);
  }
  const colored = renderProbe({ ...input, color: true });
  if (!colored.includes("\x1b["))
    throw new Error("colored output has no escapes");
  // The dashboard gets the same numbers as plain sentences.
  const summary = estimateSummary("acme/big", estimate, "none");
  if (!summary.basis.includes("sample repository")) {
    throw new Error(`summary basis: ${summary.basis}`);
  }
  if (!summary.faster || summary.recommended.command.includes("\x1b[")) {
    throw new Error(`summary: ${JSON.stringify(summary)}`);
  }
});

test("probe output: color rules follow the terminal, NO_COLOR and CI", () => {
  const env = (values: Record<string, string>) => (name: string) =>
    values[name];
  if (!wantsColor(true, env({}))) throw new Error("a terminal gets colors");
  if (wantsColor(false, env({}))) throw new Error("a pipe gets none");
  if (wantsColor(true, env({ NO_COLOR: "1" }))) throw new Error("NO_COLOR");
  if (wantsColor(true, env({ CI: "true" }))) throw new Error("CI");
});

test("probe output: durations and dollars read naturally", () => {
  const cases: [string, string][] = [
    [duration(40), "40s"],
    [duration(25 * 60), "25m"],
    [duration(85 * 60), "1h 25m"],
    [duration(120 * 60), "2h"],
    [money(0.0098), "$0.0098"],
    [money(0.64), "$0.64"],
  ];
  for (const [got, want] of cases) {
    if (got !== want) throw new Error(`${got} should be ${want}`);
  }
});

test("probe estimate: instruction files are REST calls and count toward the quota", () => {
  const quota = { limit: 5000, remaining: 3, resetAt: NOW + 30 * 60_000 };
  const input = {
    pullRequests: 0,
    includePullRequests: false,
    includeChanges: false,
    changeShare: 0,
    includeCodebase: true,
    commits: 0,
    ghConcurrent: 1,
    secondsPerCall: 0.1,
    quota,
    now: NOW,
  };
  // The tree, 3 instruction files and 1 batch: 5 calls, 4 of them REST plus
  // the metadata, more than the 3 left.
  const withFiles = estimateGithub({
    ...input,
    codebaseCalls: 5,
    codebaseGraphqlCalls: 1,
  });
  if (withFiles.calls !== 6) throw new Error(`calls: ${withFiles.calls}`);
  if (withFiles.quotaWaitSeconds === 0) {
    throw new Error("the instruction files were left out of the quota");
  }
  // Without them, the tree and the metadata fit in the 3 left.
  const without = estimateGithub({
    ...input,
    codebaseCalls: 2,
    codebaseGraphqlCalls: 1,
  });
  if (without.quotaWaitSeconds !== 0) throw new Error("2 REST calls waited");
});

test("probe output: --run carries a spend warning and the given limits show", async () => {
  const plan = bigPlan();
  const estimate = await estimateProbe(plan, OPTIONS);
  const text = renderProbe({
    repo: "acme/big",
    plan,
    estimate,
    ai: "none",
    given: { maxPrMonths: 1, maxCommits: 9999 },
    color: false,
  });
  if (!/--run starts init and spends AI credits/.test(text)) {
    throw new Error(`no --run warning:\n${text}`);
  }
  if (!text.includes("you set --max-pr-months=1 --max-commits=9999")) {
    throw new Error(`given limits not shown:\n${text}`);
  }
  const quiet = renderProbe({
    repo: "acme/big",
    plan,
    estimate,
    ai: "none",
    color: false,
  });
  if (quiet.includes("you set")) throw new Error("no limits were given");
});
