import type { Json } from "../types.ts";

export type ProbeResult = {
  includePullRequests: boolean;
  includePullRequestChanges: boolean;
  includeCommitHistory: boolean;
  maxPrMonths?: number;
  maxCommits?: number;
  maxPullRequestChangeLines?: number;
  report: Json;
  reasons: string[];
};

function year(value: unknown): number {
  return new Date(String(value)).getFullYear();
}

function percentile(values: number[], percentage: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(sorted.length * percentage) - 1)
  ];
}

function isMerge(commit: Json): boolean {
  const message = String((commit.commit as Json | undefined)?.message ?? "");
  return (
    message.startsWith("Merge ") ||
    (Array.isArray(commit.parents) && commit.parents.length > 1)
  );
}

function isConventional(commit: Json): boolean {
  return /^(feat|fix|docs|refactor|test|build|ci|chore|perf|style)(\(.+\))?!?:\s/i.test(
    String((commit.commit as Json | undefined)?.message ?? ""),
  );
}

function commitStats(commits: Json[]): {
  mergeRatio: number;
  conventionalRatio: number;
} {
  if (!commits.length) return { mergeRatio: 0, conventionalRatio: 0 };
  return {
    mergeRatio: commits.filter(isMerge).length / commits.length,
    conventionalRatio: commits.filter(isConventional).length / commits.length,
  };
}

/** Reads the commit windows of 100, newest first, against the newest 100.
 * `stableThrough` is how many commits keep the same merge and convention
 * ratios. `broke` is true when a window did not, which no later commit can
 * change. */
function scanCommitWindows(commits: Json[]): {
  stableThrough: number;
  broke: boolean;
} {
  const recent = commitStats(commits.slice(0, 100));
  let stableThrough = 100;
  for (let start = 100; start < commits.length; start += 100) {
    const window = commits.slice(start, start + 100);
    const stats = commitStats(window);
    const stable =
      Math.abs(stats.mergeRatio - recent.mergeRatio) <= 0.15 &&
      Math.abs(stats.conventionalRatio - recent.conventionalRatio) <= 0.15;
    if (!stable) return { stableThrough, broke: true };
    stableThrough = start + window.length;
  }
  return { stableThrough, broke: false };
}

/** True once more commits cannot change `recommendCommitWindow`: a window
 * already differs from the newest. probe stops paging there. */
export function commitWindowSettled(commits: Json[]): boolean {
  if (commits.length <= 300) return false;
  if (commits.filter((commit) => !isMerge(commit)).length < 100) return false;
  return scanCommitWindows(commits).broke;
}

/** `total` is the history's real size when `commits` is only its newest
 * part. A window that stays stable through the whole part reaches as far as
 * was read, since the rest is unknown. */
function recommendCommitWindow(
  commits: Json[],
  total: number = commits.length,
): number | undefined {
  if (commits.length <= 300) return undefined;
  const useful = commits.filter((commit) => !isMerge(commit));
  if (useful.length < 100) return undefined;
  const { stableThrough } = scanCommitWindows(commits);
  return stableThrough < total ? stableThrough : undefined;
}

/** How many pull requests a repository has, and how many were last updated
 * in each year. probe gets these from GraphQL counts without listing a
 * single pull request, or from the REST listing when GraphQL fails. */
export type PullCounts = { total: number; byYear: Map<number, number> };

/** The counts of a listed set of pull requests, by `updated_at` year. */
export function pullCountsFromList(pulls: Json[]): PullCounts {
  const byYear = new Map<number, number>();
  for (const pull of pulls) {
    const itemYear = year(pull.updated_at);
    byYear.set(itemYear, (byYear.get(itemYear) ?? 0) + 1);
  }
  return { total: pulls.length, byYear };
}

function recommendPrWindow(
  counts: PullCounts,
  latestReleaseAt?: string,
): number | undefined {
  if (!counts.total) return undefined;
  const years = counts.byYear;
  const oldest = Math.min(
    ...[...years.entries()]
      .filter(([, count]) => count > 0)
      .map(([itemYear]) => itemYear),
  );
  const current = new Date().getFullYear();
  const span = current - oldest + 1;
  if (counts.total <= 150 || span <= 3) return undefined;

  const recentTwoYears =
    (years.get(current) ?? 0) + (years.get(current - 1) ?? 0);
  const releaseAgeMonths = latestReleaseAt
    ? (Date.now() - new Date(latestReleaseAt).getTime()) /
      (30.44 * 24 * 60 * 60 * 1_000)
    : Infinity;
  if (
    recentTwoYears >= 100 &&
    (releaseAgeMonths <= 18 || recentTwoYears / counts.total >= 0.35)
  ) {
    return 24;
  }

  const target = counts.total * 0.85;
  let covered = 0;
  let windowYears = 0;
  while (windowYears < span && (covered < target || windowYears < 2)) {
    windowYears++;
    covered += years.get(current - windowYears + 1) ?? 0;
  }
  return windowYears < span ? windowYears * 12 : undefined;
}

type DiffSamples = {
  diffs: number[];
  medianDiff: number;
  p90Diff: number;
  maxDiff: number;
};

type Windows = {
  maxPrMonths?: number;
  maxCommits?: number;
  includeChanges: boolean;
  maxChangeLines?: number;
};

type CommitSignal = {
  commitSignal: ReturnType<typeof commitStats>;
  sampled: boolean;
  sampledUseful: number;
  usefulCommits: number;
  includeCommitHistory: boolean;
};

function readPullCounts(pullsOrCounts: Json[] | PullCounts): {
  counts: PullCounts;
  years: Map<number, number>;
} {
  const counts = Array.isArray(pullsOrCounts)
    ? pullCountsFromList(pullsOrCounts)
    : pullsOrCounts;
  const years = new Map(
    [...counts.byYear.entries()].filter(([, count]) => count > 0),
  );
  return { counts, years };
}

function readDiffSamples(detailSamples: Json[]): DiffSamples {
  const diffs = detailSamples
    .map(
      (detail) => Number(detail.additions ?? 0) + Number(detail.deletions ?? 0),
    )
    .filter((value) => value >= 0);
  return {
    diffs,
    medianDiff: percentile(diffs, 0.5),
    p90Diff: percentile(diffs, 0.9),
    maxDiff: Math.max(...diffs, 0),
  };
}

function workOutWindows(
  counts: PullCounts,
  samples: DiffSamples,
  latestReleaseAt: string,
  commits: Json[],
  totalCommits: number,
): Windows {
  const { diffs, p90Diff, maxDiff } = samples;
  const maxPrMonths = recommendPrWindow(counts, latestReleaseAt);
  const maxCommits = recommendCommitWindow(commits, totalCommits);
  const includeChanges = counts.total > 0 && diffs.length > 0;
  const maxChangeLines =
    includeChanges && diffs.length >= 10 && p90Diff < maxDiff
      ? Math.max(100, Math.ceil(p90Diff / 100) * 100)
      : undefined;
  return { maxPrMonths, maxCommits, includeChanges, maxChangeLines };
}

function readCommitSignal(commits: Json[], totalCommits: number): CommitSignal {
  const commitSignal = commitStats(commits);
  const sampled = commits.length > 0 && totalCommits > commits.length;
  const sampledUseful = commits.filter((commit) => !isMerge(commit)).length;
  // A partly read history counts its non-merge commits from the sampled
  // merge ratio, and the report says so.
  const usefulCommits = sampled
    ? Math.round((sampledUseful / commits.length) * totalCommits)
    : sampledUseful;
  const includeCommitHistory =
    usefulCommits >= 20 && commitSignal.mergeRatio < 0.75;
  return {
    commitSignal,
    sampled,
    sampledUseful,
    usefulCommits,
    includeCommitHistory,
  };
}

function prWindowReasons(
  counts: PullCounts,
  maxPrMonths: number | undefined,
  latestReleaseAt: string,
): string[] {
  if (maxPrMonths) {
    const releaseAgeMonths = latestReleaseAt
      ? (Date.now() - new Date(latestReleaseAt).getTime()) /
        (30.44 * 24 * 60 * 60 * 1_000)
      : Infinity;
    return [
      releaseAgeMonths <= 18
        ? `A release from ${latestReleaseAt.slice(
            0,
            10,
          )} is recent. Use the last ${maxPrMonths} months to prioritize the current contribution and release process.`
        : `The last ${maxPrMonths} months cover at least 85% of pull requests. Older history is a minority.`,
    ];
  }
  return counts.total
    ? [
        "Pull request volume or history span is small enough to keep all PR months.",
      ]
    : [];
}

function commitHistoryReasons(commits: Json[], signal: CommitSignal): string[] {
  if (signal.includeCommitHistory) {
    return [
      `${signal.usefulCommits} non-merge commits contain enough signal to analyze commit conventions.`,
    ];
  }
  if (!commits.length) return [];
  // Only claim the history is noise when the useful-commit ratio actually
  // supports it. With `commits: 8 · useful: 5` the ratio is above a half,
  // and the old unconditional sentence contradicted the numbers beside it.
  const usefulRatio = signal.sampledUseful / commits.length;
  if (usefulRatio < 0.5) {
    return [
      "Commit history is mostly merge/noise commits, so it is not recommended as a source.",
    ];
  }
  return [
    `Commit history is short (${commits.length} ${
      commits.length === 1 ? "commit" : "commits"
    }), so it is not recommended as a source yet.`,
  ];
}

function noCommitsReasons(commits: Json[]): string[] {
  return commits.length
    ? []
    : [
        "The repository has no commits yet, so there is no history or code to read.",
      ];
}

function changeLinesReasons(
  maxChangeLines: number | undefined,
  p90Diff: number,
): string[] {
  return maxChangeLines
    ? [
        `The sampled diff p90 is ${p90Diff} lines. The cap keeps the largest outliers out while retaining about 90% of sampled diffs.`,
      ]
    : [];
}

export function analyzeProbe(
  meta: Json,
  pullsOrCounts: Json[] | PullCounts,
  detailSamples: Json[],
  commits: Json[],
  /** The history's real commit count when `commits` is only its newest part. */
  totalCommits: number = commits.length,
): ProbeResult {
  const { counts, years } = readPullCounts(pullsOrCounts);
  const samples = readDiffSamples(detailSamples);
  const latestReleaseAt = String(meta.latest_release_at ?? "");
  const { maxPrMonths, maxCommits, includeChanges, maxChangeLines } =
    workOutWindows(counts, samples, latestReleaseAt, commits, totalCommits);
  const signal = readCommitSignal(commits, totalCommits);
  const { commitSignal, sampled, usefulCommits, includeCommitHistory } = signal;

  return {
    includePullRequests: counts.total > 0,
    includePullRequestChanges: includeChanges,
    includeCommitHistory,
    maxPrMonths,
    maxCommits: includeCommitHistory ? maxCommits : undefined,
    maxPullRequestChangeLines: maxChangeLines,
    reasons: [
      ...prWindowReasons(counts, maxPrMonths, latestReleaseAt),
      ...commitHistoryReasons(commits, signal),
      ...noCommitsReasons(commits),
      ...changeLinesReasons(maxChangeLines, samples.p90Diff),
    ],
    report: {
      pullRequests: counts.total,
      pullRequestYears: Object.fromEntries([...years.entries()].sort()),
      sampledPullRequests: detailSamples.length,
      diffLines: {
        median: samples.medianDiff,
        p90: samples.p90Diff,
        maximum: samples.maxDiff,
      },
      commits: totalCommits,
      usefulCommits,
      ...(sampled
        ? { usefulCommitsEstimated: true, sampledCommits: commits.length }
        : {}),
      commitSignal,
      defaultBranch: String(meta.default_branch ?? "main"),
      latestReleaseAt: latestReleaseAt || undefined,
    },
  };
}
