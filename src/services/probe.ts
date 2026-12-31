/** The reading half of `co-maintainer probe`, shared by the CLI and the
 * dashboard's Add repository preview.
 *
 * It only reads: no guide is written, nothing is cached here. The CLI adds
 * the estimate, the printing and `--run`, `/api/repos/preview` adds the
 * access check and returns the plan for confirmation. Keeping one
 * implementation means the number an operator confirms is the number `init`
 * would be given. */
import { analyzeProbe } from "../knowledge/probe.ts";
import type { ProbeResult } from "../knowledge/probe.ts";
import { importantCodebasePaths, withinPrWindow } from "../github/collect.ts";
import {
  agentInstructionsPattern,
  matchInstructionPaths,
} from "../knowledge/instruction_files.ts";
import type { GithubQuota } from "../ai/estimate.ts";
import {
  REVIEW_SAMPLE_SIZE,
  type ReviewSamplePull,
} from "../ai/review_estimate.ts";
import { timed } from "../util/log.ts";
import { readProbeCommits } from "./probe_commits.ts";
import { readProbePulls, type ProbePulls } from "./probe_pulls.ts";
import { FILE_BATCH } from "../github/graphql_files.ts";
import type { GitHubClient, Json } from "../types.ts";
import { getPull, type GitHubPull } from "../github/pull.ts";
import { mapWithLimit } from "../util/map_limit.ts";

export type ProbePlan = {
  analysis: ProbeResult;
  /** The `init` flags the analysis implies, in command order. */
  recommendation: string[];
  /** The whole `co-maintainer init owner/repo …` line. */
  command: string;
  /** The analysis report plus the recommendation and reasons, for storage. */
  report: Json;
  /** Every listed pull request's `updated_at`, newest first, so a window of
   * any length can be counted the way `init` counts it. Only after a REST
   * listing. */
  pullUpdatedAt?: string[];
  /** Pull requests updated in the last N months, by N, for the windows the
   * estimate prices. */
  pullWindows?: Record<number, number>;
  /** The share of sampled diffs that fit the recommended change line cap. */
  changeShare: number;
  /** The newest pull requests a review would see, with their files. */
  reviewSample: ReviewSamplePull[];
  /** What the probe's own GitHub calls measured. */
  github: {
    calls: number;
    /** The probe's own REST calls: what `gh api rate_limit` shows as `used`
     * on the core quota. */
    restCalls: number;
    /** The probe's own GraphQL calls, which have a quota of their own. */
    graphqlCalls: number;
    secondsPerCall: number;
    quota?: GithubQuota;
    /** The calls the codebase read would take: the tree, the instruction
     * files and the important files. Absent when the tree is unreadable. */
    codebaseCalls?: number;
    /** The part of `codebaseCalls` that is GraphQL batches. */
    codebaseGraphqlCalls?: number;
  };
};

/** Pull requests in a plan's window: from the listing when there is one,
 * else from the counted windows, else the total. */
export function pullsInWindow(
  plan: Pick<ProbePlan, "pullUpdatedAt" | "pullWindows" | "analysis">,
  months: number | undefined,
): number {
  if (plan.pullUpdatedAt)
    return pullRequestsInWindow(plan.pullUpdatedAt, months);
  const total = Number(plan.analysis.report.pullRequests ?? 0);
  if (!months) return total;
  return plan.pullWindows?.[months] ?? total;
}

/** Pull requests updated in the last `months` months, as `init` counts them. */
export function pullRequestsInWindow(
  pullUpdatedAt: string[],
  months: number | undefined,
): number {
  return pullUpdatedAt.filter((updatedAt) => withinPrWindow(updatedAt, months))
    .length;
}

/** A pull request review runs on: not a bot's, not a draft, with changes.
 * The App skips drafts and bot authors (`app.ts`, `webhook.ts`). */
export function reviewable(detail: Json): boolean {
  const user = (detail.user ?? {}) as Json;
  const bot =
    String(user.type ?? "") === "Bot" ||
    String(user.login ?? "").endsWith("[bot]");
  const lines = Number(detail.additions ?? 0) + Number(detail.deletions ?? 0);
  return !bot && detail.draft !== true && lines > 0;
}

/** Counts the client's calls and how long they took. A paged read counts
 * each page. */
function measured(client: GitHubClient): {
  client: GitHubClient;
  stats: () => {
    calls: number;
    restCalls: number;
    graphqlCalls: number;
    secondsPerCall: number;
  };
} {
  let calls = 0;
  let graphqlCalls = 0;
  let seconds = 0;
  const wrapped: GitHubClient = {
    request: async <T>(endpoint: string): Promise<T> => {
      const started = performance.now();
      try {
        return await client.request<T>(endpoint);
      } finally {
        calls++;
        seconds += (performance.now() - started) / 1_000;
      }
    },
    pages: async <T>(
      endpoint: string,
      limit?: number,
      progress?: (page: number, fetched: number) => void,
    ): Promise<T[]> => {
      const started = performance.now();
      let pages = 0;
      try {
        return await client.pages<T>(endpoint, limit, (page, fetched) => {
          pages = page;
          progress?.(page, fetched);
        });
      } finally {
        calls += Math.max(1, pages);
        seconds += (performance.now() - started) / 1_000;
      }
    },
    // GraphQL goes through `write`, so it is counted like any other call.
    ...(client.write
      ? {
          write: async <T>(endpoint: string, body: unknown): Promise<T> => {
            const started = performance.now();
            try {
              return await client.write!<T>(endpoint, body);
            } finally {
              calls++;
              if (endpoint === "graphql") graphqlCalls++;
              seconds += (performance.now() - started) / 1_000;
            }
          },
        }
      : {}),
  };
  return {
    client: wrapped,
    stats: () => ({
      calls,
      restCalls: calls - graphqlCalls,
      graphqlCalls,
      secondsPerCall: calls > 0 ? seconds / calls : 0,
    }),
  };
}

/** The core quota from `/rate_limit`, which itself costs nothing. */
async function readQuota(
  client: GitHubClient,
): Promise<GithubQuota | undefined> {
  try {
    const body = await client.request<Json>("rate_limit");
    const core = ((body.resources ?? {}) as Json).core as Json | undefined;
    const limit = Number(core?.limit);
    const remaining = Number(core?.remaining);
    const reset = Number(core?.reset);
    if (![limit, remaining, reset].every(Number.isFinite)) return undefined;
    return { limit, remaining, resetAt: reset * 1_000 };
  } catch {
    return undefined;
  }
}

type TimedRun = <T>(label: string, fn: () => Promise<T>) => Promise<T>;

type CommitHistory = Awaited<ReturnType<typeof readProbeCommits>>;

/** What every reading step of one probe shares. */
type ProbeRun = {
  client: GitHubClient;
  repo: string;
  say: (message: string) => void;
  timedRun: TimedRun;
  costOnly: boolean | undefined;
};

/** The repository's metadata and when it last released, empty when the
 * releases cannot be read. */
async function readRepository({
  client,
  repo,
  say,
  timedRun,
}: ProbeRun): Promise<{ meta: Json; latestReleaseAt: string }> {
  say(`reading ${repo} metadata`);
  const meta = await timedRun("probe repository metadata", () =>
    client.request<Json>(`repos/${repo}`),
  );

  let latestReleaseAt = "";
  try {
    const releases = await timedRun("probe release metadata", () =>
      client.pages<Json>(`repos/${repo}/releases?per_page=1`, 1),
    );
    latestReleaseAt = String(
      releases[0]?.published_at ?? releases[0]?.created_at ?? "",
    );
  } catch {
    // Release metadata is an optional probe signal.
  }
  return { meta, latestReleaseAt };
}

function countPulls(
  { client, repo, say, timedRun, costOnly }: ProbeRun,
  meta: Json,
): Promise<ProbePulls> {
  return timedRun("probe pull request counts", () =>
    readProbePulls(client, repo, meta, say, costOnly),
  );
}

/** The sampled pull requests with their line counts: those the counts already
 * carried, then one read for each of `targets`. */
async function samplePullDetails(
  { client, repo, say, timedRun }: ProbeRun,
  known: Json[],
  targets: Json[],
  concurrency: number,
): Promise<Json[]> {
  const detailSamples: Json[] = [...known];
  if (targets.length) {
    say(
      `sampling ${targets.length} pull request details · concurrency=${concurrency}`,
    );
  }
  await timedRun("probe PR detail sampling", async () => {
    let completed = 0;
    const details = await mapWithLimit(
      targets,
      concurrency,
      async (pull): Promise<GitHubPull | undefined> => {
        try {
          return await getPull(client, repo, Number(pull.number));
        } catch {
          // A missing detail should not invalidate the rest of the probe.
          return undefined;
        } finally {
          completed++;
          say(`PR detail sampling · ${completed}/${targets.length}`);
        }
      },
    );
    detailSamples.push(
      ...details.filter((detail): detail is GitHubPull => !!detail),
    );
  });
  return detailSamples;
}

/** The newest commits and the history's size, none of it under `costOnly`. */
async function readHistory(
  { client, repo, say, timedRun, costOnly }: ProbeRun,
  meta: Json,
  branch: string,
  sampledDetails: number,
): Promise<CommitHistory> {
  say(`sampled ${sampledDetails} PR details · reading ${branch} commits`);
  const history = costOnly
    ? { commits: [], total: 0 }
    : await timedRun("probe commit history", () =>
        readProbeCommits(client, repo, meta, say),
      );
  const read = history.commits.length;
  say(
    history.total > read
      ? `commit history · ${read} of ${history.total} commits read`
      : `commit history · ${read} commits read`,
  );
  return history;
}

function analyzeRepository(
  meta: Json,
  latestReleaseAt: string,
  counts: ProbePulls["counts"],
  detailSamples: Json[],
  history: CommitHistory,
  timedRun: TimedRun,
): Promise<ProbeResult> {
  return timedRun("probe analysis", async () =>
    analyzeProbe(
      { ...meta, latest_release_at: latestReleaseAt },
      counts,
      detailSamples,
      history.commits,
      history.total,
    ),
  );
}

/** What the estimate needs on top of the analysis: the review sample, the
 * codebase calls and the quota. None of them is read under `costOnly`. */
async function readEstimateInputs(
  { client, repo, say, timedRun, costOnly }: ProbeRun,
  unmeasuredClient: GitHubClient,
  branch: string,
  detailSamples: Json[],
  concurrency: number,
) {
  const reviewSample = await timedRun("probe review sample", () =>
    costOnly
      ? Promise.resolve([])
      : sampleReviews(client, repo, detailSamples, concurrency, say),
  );
  const codebase = costOnly
    ? undefined
    : await countCodebaseCalls(client, repo, branch);
  const quota = costOnly ? undefined : await readQuota(unmeasuredClient);
  return { reviewSample, codebase, quota };
}

/** The share of sampled diffs at or under the cap, 1 without a cap. */
function shareUnderCap(details: Json[], cap: number | undefined): number {
  const sampledLines = details.map(
    (detail) => Number(detail.additions ?? 0) + Number(detail.deletions ?? 0),
  );
  return cap === undefined || sampledLines.length === 0
    ? 1
    : sampledLines.filter((lines) => lines <= cap).length / sampledLines.length;
}

/** The `init` flags the analysis implies, in command order. */
function recommendedFlags(
  analysis: ProbeResult,
  totalPulls: number,
  meta: Json,
): string[] {
  const recommendation = ["--include-codebase"];
  if (analysis.includePullRequests)
    recommendation.push("--include-pull-requests");
  if (analysis.includePullRequestChanges) {
    recommendation.push("--include-pull-request-changes");
  }
  if (analysis.includeCommitHistory) {
    recommendation.push("--include-commit-history");
  }
  if (totalPulls || Boolean(meta.has_issues)) {
    recommendation.push("--include-how-repo-works");
  }
  if (analysis.maxPullRequestChangeLines) {
    recommendation.push(
      `--max-pull-request-change-lines=${analysis.maxPullRequestChangeLines}`,
    );
  }
  if (analysis.maxPrMonths) {
    recommendation.push(`--max-pr-months=${analysis.maxPrMonths}`);
  }
  if (analysis.maxCommits) {
    recommendation.push(`--max-commits=${analysis.maxCommits}`);
  }
  return recommendation;
}

function probeReport(
  repo: string,
  analysis: ProbeResult,
  command: string,
): Json {
  return {
    repo,
    ...analysis.report,
    recommendations: {
      includePullRequests: analysis.includePullRequests,
      includePullRequestChanges: analysis.includePullRequestChanges,
      includeCommitHistory: analysis.includeCommitHistory,
      maxPrMonths: analysis.maxPrMonths ?? "all",
      maxCommits: analysis.maxCommits ?? "all",
      maxPullRequestChangeLines: analysis.maxPullRequestChangeLines ?? "all",
    },
    reasons: analysis.reasons,
    recommendedCommand: command,
    createdAt: new Date().toISOString(),
  };
}

function assemblePlan({
  pullData,
  stats,
  quota,
  codebase,
  ...found
}: Pick<
  ProbePlan,
  | "analysis"
  | "recommendation"
  | "command"
  | "report"
  | "changeShare"
  | "reviewSample"
> & {
  pullData: ProbePulls;
  stats: ReturnType<ReturnType<typeof measured>["stats"]>;
  quota: GithubQuota | undefined;
  codebase: Awaited<ReturnType<typeof countCodebaseCalls>>;
}): ProbePlan {
  return {
    analysis: found.analysis,
    recommendation: found.recommendation,
    command: found.command,
    report: found.report,
    ...(pullData.updatedAt ? { pullUpdatedAt: pullData.updatedAt } : {}),
    pullWindows: pullData.windows,
    changeShare: found.changeShare,
    reviewSample: found.reviewSample,
    github: {
      ...stats,
      quota,
      ...(codebase
        ? {
            codebaseCalls: codebase.total,
            codebaseGraphqlCalls: codebase.graphql,
          }
        : {}),
    },
  };
}

export async function probePlan(
  githubClient: GitHubClient,
  repo: string,
  opts: {
    ghConcurrent: number;
    logTime?: boolean;
    log?: (message: string) => void;
    /** Read only what `init`'s AI cost depends on: the metadata, the newest
     * release and the pull request counts. The AI estimate is the same as a
     * full probe's, everything else in the plan is not to be used. */
    costOnly?: boolean;
  },
): Promise<ProbePlan> {
  const say = opts.log ?? (() => {});
  const { client, stats } = measured(githubClient);
  const timedRun: TimedRun = (label, fn) =>
    timed(label, opts.logTime ?? false, fn);
  const { costOnly, ghConcurrent } = opts;
  const run: ProbeRun = { client, repo, say, timedRun, costOnly };

  const { meta, latestReleaseAt } = await readRepository(run);
  const pullData = await countPulls(run, meta);
  const known = pullData.details ?? [];
  const targets = costOnly ? [] : (pullData.targets ?? []);
  const details = await samplePullDetails(run, known, targets, ghConcurrent);
  const branch = String(meta.default_branch ?? "main");
  const history = await readHistory(run, meta, branch, details.length);
  const analysis = await analyzeRepository(
    meta,
    latestReleaseAt,
    pullData.counts,
    details,
    history,
    timedRun,
  );
  const { reviewSample, codebase, quota } = await readEstimateInputs(
    run,
    githubClient,
    branch,
    details,
    ghConcurrent,
  );
  const cap = analysis.maxPullRequestChangeLines;
  const changeShare = shareUnderCap(details, cap);
  const total = pullData.counts.total;
  const recommendation = recommendedFlags(analysis, total, meta);
  const command = ["co-maintainer", "init", repo, ...recommendation].join(" ");
  const report = probeReport(repo, analysis, command);
  return assemblePlan({
    analysis,
    recommendation,
    command,
    report,
    changeShare,
    reviewSample,
    pullData,
    stats: stats(),
    quota,
    codebase,
  });
}

/** How many calls the codebase read of `init` would take, from the tree:
 * the tree itself, the instruction files under the default pattern, and the
 * important files. */
async function countCodebaseCalls(
  client: GitHubClient,
  repo: string,
  branch: string,
): Promise<{ total: number; graphql: number } | undefined> {
  try {
    const response = await client.request<Json>(
      `repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );
    const tree = (Array.isArray(response.tree) ? response.tree : [])
      .filter((item) => (item as Json).type === "blob")
      .map((item) => String((item as Json).path));
    const pattern = agentInstructionsPattern(undefined);
    const instructions = pattern ? matchInstructionPaths(tree, pattern) : [];
    const important = importantCodebasePaths(tree, new Set(instructions));
    // The tree and each instruction file with REST, and the important files
    // in GraphQL batches, which have their own quota.
    const graphql = Math.ceil(important.length / FILE_BATCH);
    return { total: 1 + instructions.length + graphql, graphql };
  } catch {
    return undefined;
  }
}

/** The newest reviewable pull requests of the sample, with their files: the
 * diff a review would be given. A pull request whose files cannot be read is
 * left out. */
async function sampleReviews(
  client: GitHubClient,
  repo: string,
  details: Json[],
  concurrency: number,
  say: (message: string) => void,
): Promise<ReviewSamplePull[]> {
  const newest = details
    .filter(reviewable)
    .sort((a, b) =>
      String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")),
    )
    .slice(0, REVIEW_SAMPLE_SIZE);
  say(`reading files of ${newest.length} recent pull requests`);
  const sample = await mapWithLimit(
    newest,
    concurrency,
    async (detail): Promise<ReviewSamplePull | undefined> => {
      const number = Number(detail.number);
      try {
        const files = await client.pages<Json>(
          `repos/${repo}/pulls/${number}/files`,
        );
        return {
          number,
          changedLines:
            Number(detail.additions ?? 0) + Number(detail.deletions ?? 0),
          files: files.map((file) => ({
            changes: Number(file.changes ?? 0),
            patchChars: String(file.patch ?? "").length,
          })),
        };
      } catch {
        // One unreadable pull request leaves the rest of the sample.
        return undefined;
      }
    },
  );
  return sample.filter((pull): pull is ReviewSamplePull => pull !== undefined);
}

/** The `RepoConfig` patch that matches a recommendation, so a confirmed
 * preview stores the same limits the printed command carries. */
export function recommendationPatch(recommendation: string[]): {
  includeCodebase: boolean;
  includePullRequests: boolean;
  includePullRequestChanges: boolean;
  includeCommitHistory: boolean;
  includeHowRepoWorks: boolean;
  maxPrMonths?: number;
  maxCommits?: number;
  maxPullRequestChangeLines?: number;
} {
  const has = (flag: string) => recommendation.includes(flag);
  const value = (name: string): number | undefined => {
    const match = recommendation.find((flag) => flag.startsWith(`${name}=`));
    if (!match) return undefined;
    const number = Number(match.slice(name.length + 1));
    return Number.isFinite(number) ? number : undefined;
  };
  return {
    includeCodebase: has("--include-codebase"),
    includePullRequests: has("--include-pull-requests"),
    includePullRequestChanges: has("--include-pull-request-changes"),
    includeCommitHistory: has("--include-commit-history"),
    includeHowRepoWorks: has("--include-how-repo-works"),
    maxPrMonths: value("--max-pr-months"),
    maxCommits: value("--max-commits"),
    maxPullRequestChangeLines: value("--max-pull-request-change-lines"),
  };
}
