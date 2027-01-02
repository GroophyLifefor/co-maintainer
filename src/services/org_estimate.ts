/** `estimate --org`: what `init` would cost for a whole organisation.
 *
 * Each repository is priced with the single-repository estimate `probe` uses,
 * reading only what the AI cost depends on.
 * Above `SAMPLE_SIZE` repositories only a random sample is priced, and the
 * mean is scaled to the selection. Nothing is written for any repository. */
import { graphql } from "../github/graphql.ts";
import { loadPrices } from "../ai/pricing.ts";
import { probePlan } from "./probe.ts";
import { estimateProbe } from "./probe_estimate.ts";
import { interrupted } from "../util/interrupt.ts";
import { timed } from "../util/log.ts";
import { mapWithLimit } from "../util/map_limit.ts";
import type { GitHubClient } from "../types.ts";

export const SAMPLE_SIZE = 20;
export const ACTIVE_DAYS = 30;
/** Repositories priced at the same time. */
const REPO_CONCURRENCY = 5;

export type OrgRepo = {
  name: string;
  codeBytes: number;
  /** When its newest pull request was opened. */
  lastPullAt?: string;
  /** Pull requests opened in the last `ACTIVE_DAYS` days, up to 100. */
  recentPulls: number;
};

/** Low and high, as the single-repository estimate gives them. */
type Range = [number, number];

export type RepoCost = {
  repo: string;
  usd: Range | null;
  tokensIn: Range;
  tokensOut: Range;
};

export type OrgEstimate = {
  org: string;
  selection: "active" | "all";
  repositories: { total: number; active: number; selected: number };
  /** Code in the selected repositories, as GitHub counts it by language. */
  codeBytes: number;
  models: { ai: string; low: string | null; high: string | null };
  /** For the whole selection. `usd` is null when no price is known. */
  cost: { usd: Range | null; tokensIn: Range; tokensOut: Range };
  basis: {
    method: "each" | "sample";
    repositories: RepoCost[];
    failed: { repo: string; error: string }[];
    /** Per repository. Absent when nothing is selected. */
    mean?: Omit<RepoCost, "repo">;
    lowest?: RepoCost;
    highest?: RepoCost;
  };
  /** True when OpenRouter prices were needed but could not be read. */
  pricesUnavailable: boolean;
};

export type OrgEstimateOptions = {
  org: string;
  all: boolean;
  ai: string;
  lowModel?: string;
  highModel?: string;
  ghConcurrent: number;
  aiConcurrent: number;
  /** `--log-time`: print how long each phase took. */
  logTime: boolean;
  log?: (message: string) => void;
  /** The organisation's repositories, when the caller has listed them. */
  repos?: OrgRepo[];
  /** Test seams. */
  random?: () => number;
  now?: number;
};

const REPOS_QUERY = `query($org: String!, $after: String) {
  organization(login: $org) {
    repositories(first: 100, after: $after, orderBy: { field: NAME, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        nameWithOwner
        languages(first: 1) { totalSize }
        pullRequests(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { createdAt } }
      }
    }
  }
}`;

type ReposAnswer = {
  organization?: {
    repositories: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: ({
        nameWithOwner: string;
        languages?: { totalSize?: number } | null;
        pullRequests?: { nodes?: { createdAt?: string }[] };
      } | null)[];
    };
  } | null;
};

const noOrganisation = (org: string) =>
  `GitHub has no organisation ${org} that this account can see. A user account is not an organisation.`;

/** Every repository of the organisation the credential can see, 100 a call. */
export async function listOrgRepos(
  client: GitHubClient,
  org: string,
  log: (message: string) => void = () => {},
  now: number = Date.now(),
): Promise<OrgRepo[]> {
  const since = activeSince(now);
  const repos: OrgRepo[] = [];
  let after: string | null = null;
  do {
    const data: ReposAnswer = await graphql<ReposAnswer>(client, REPOS_QUERY, {
      org,
      after,
    }).catch((error: unknown) => {
      if (String(error).includes("Could not resolve to an Organization")) {
        throw new Error(noOrganisation(org));
      }
      throw error;
    });
    const page = data.organization?.repositories;
    if (!page) throw new Error(noOrganisation(org));
    for (const node of page.nodes) {
      if (!node) continue;
      repos.push({
        name: node.nameWithOwner,
        codeBytes: Number(node.languages?.totalSize ?? 0),
        lastPullAt: node.pullRequests?.nodes?.[0]?.createdAt,
        recentPulls: (node.pullRequests?.nodes ?? []).filter(
          (pull) => pull.createdAt && Date.parse(pull.createdAt) >= since,
        ).length,
      });
    }
    log(`listed ${repos.length} repositories`);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return repos;
}

const activeSince = (now: number): number => now - ACTIVE_DAYS * 86_400_000;

/** The repositories an organisation command covers: every one with `all`,
 * else those with a pull request opened in the last `ACTIVE_DAYS` days. */
export function selectRepos(
  repos: OrgRepo[],
  all: boolean,
  now: number = Date.now(),
): { active: OrgRepo[]; selected: OrgRepo[] } {
  const since = activeSince(now);
  const active = repos.filter(
    (repo) => repo.lastPullAt && Date.parse(repo.lastPullAt) >= since,
  );
  return { active, selected: all ? repos : active };
}

/** `size` items picked at random, or all of them when there are no more. */
export function sample<T>(
  items: T[],
  size: number,
  random: () => number = Math.random,
): T[] {
  if (items.length <= size) return items;
  const pool = [...items];
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, size);
}

const middle = (range: Range): number => (range[0] + range[1]) / 2;

/** Dollars when known, else tokens: what one repository weighs. */
function weight(cost: Omit<RepoCost, "repo">): number {
  return cost.usd
    ? middle(cost.usd)
    : middle(cost.tokensIn) + middle(cost.tokensOut);
}

function meanRange(ranges: Range[]): Range {
  const sum = (at: 0 | 1) => ranges.reduce((total, r) => total + r[at], 0);
  return [sum(0) / ranges.length, sum(1) / ranges.length];
}

const scale = (range: Range, by: number): Range => [
  range[0] * by,
  range[1] * by,
];

type Say = (message: string) => void;

type ChosenRepos = {
  total: number;
  active: number;
  selected: OrgRepo[];
  /** The ones to price: all of the selection, or a sample of it. */
  picked: OrgRepo[];
};

type PricedRepos = {
  priced: RepoCost[];
  failed: { repo: string; error: string }[];
  pricesUnavailable: boolean;
};

async function chooseRepos(
  client: GitHubClient,
  options: OrgEstimateOptions,
  say: Say,
): Promise<ChosenRepos> {
  const repos =
    options.repos ??
    (await timed("list repositories", options.logTime, () =>
      listOrgRepos(client, options.org, say, options.now),
    ));
  const { active, selected } = selectRepos(repos, options.all, options.now);
  const picked = sample(selected, SAMPLE_SIZE, options.random);
  return { total: repos.length, active: active.length, selected, picked };
}

/** Reads the price list once, so the repositories share the cached copy. */
async function readPriceList(
  options: OrgEstimateOptions,
  picked: number,
): Promise<void> {
  const needsPrices =
    options.ai === "openrouter" &&
    Boolean(options.lowModel && options.highModel);
  if (needsPrices && picked) {
    await timed("read model prices", options.logTime, () => loadPrices());
  }
}

async function estimateRepo(
  client: GitHubClient,
  options: OrgEstimateOptions,
  repo: string,
): Promise<{ cost: RepoCost; pricesUnavailable: boolean }> {
  const plan = await probePlan(client, repo, {
    ghConcurrent: options.ghConcurrent,
    costOnly: true,
  });
  const estimate = await estimateProbe(plan, {
    repo,
    ai: options.ai,
    lowModel: options.lowModel,
    highModel: options.highModel,
    ghConcurrent: options.ghConcurrent,
    aiConcurrent: options.aiConcurrent,
  });
  const { usd, tokensIn, tokensOut } = estimate.recommended.ai;
  return {
    cost: { repo, usd: usd ?? null, tokensIn, tokensOut },
    pricesUnavailable: estimate.pricesUnavailable,
  };
}

/** Prices each picked repository. One that fails is listed, not thrown,
 * except after Ctrl-C. */
async function estimatePicked(
  client: GitHubClient,
  options: OrgEstimateOptions,
  picked: OrgRepo[],
  say: Say,
): Promise<PricedRepos> {
  const failed: { repo: string; error: string }[] = [];
  let pricesUnavailable = false;
  let done = 0;
  const progress = (repo: string) =>
    say(`estimated ${++done}/${picked.length} · ${repo}`);
  const costs = await timed("estimate repositories", options.logTime, () =>
    mapWithLimit(
      picked,
      REPO_CONCURRENCY,
      async ({ name: repo }): Promise<RepoCost> => {
        const result = await estimateRepo(client, options, repo);
        pricesUnavailable ||= result.pricesUnavailable;
        progress(repo);
        return result.cost;
      },
      {
        onError: (error, { name: repo }) => {
          if (interrupted()) throw error;
          failed.push({
            repo,
            error: error instanceof Error ? error.message : String(error),
          });
          progress(repo);
        },
      },
    ),
  );
  const priced = costs.filter((cost): cost is RepoCost => cost !== undefined);
  return { priced, failed, pricesUnavailable };
}

/** Per repository. Dollars only when every one of them has a price. */
function meanCost(priced: RepoCost[]): Omit<RepoCost, "repo"> | undefined {
  if (!priced.length) return undefined;
  const allPriced = priced.every((cost) => cost.usd);
  return {
    usd: allPriced ? meanRange(priced.map((cost) => cost.usd!)) : null,
    tokensIn: meanRange(priced.map((cost) => cost.tokensIn)),
    tokensOut: meanRange(priced.map((cost) => cost.tokensOut)),
  };
}

function buildEstimate(
  options: OrgEstimateOptions,
  { total, active, selected, picked }: ChosenRepos,
  { priced, failed, pricesUnavailable }: PricedRepos,
): OrgEstimate {
  if (picked.length && !priced.length) {
    throw new Error(
      `No repository of ${options.org} could be estimated. ${failed[0].repo}: ${failed[0].error}`,
    );
  }
  const mean = meanCost(priced);
  const byWeight = [...priced].sort((a, b) => weight(a) - weight(b));
  const count = selected.length;

  return {
    org: options.org,
    selection: options.all ? "all" : "active",
    repositories: { total, active, selected: count },
    codeBytes: selected.reduce((sum, repo) => sum + repo.codeBytes, 0),
    models: {
      ai: options.ai,
      low: options.lowModel ?? null,
      high: options.highModel ?? null,
    },
    cost: {
      usd: mean?.usd ? scale(mean.usd, count) : null,
      tokensIn: scale(mean?.tokensIn ?? [0, 0], count),
      tokensOut: scale(mean?.tokensOut ?? [0, 0], count),
    },
    basis: {
      method: count > SAMPLE_SIZE ? "sample" : "each",
      repositories: priced,
      failed,
      ...(mean
        ? {
            mean,
            lowest: byWeight[0],
            highest: byWeight[byWeight.length - 1],
          }
        : {}),
    },
    pricesUnavailable,
  };
}

export async function estimateOrg(
  client: GitHubClient,
  options: OrgEstimateOptions,
): Promise<OrgEstimate> {
  const say = options.log ?? (() => {});
  const chosen = await chooseRepos(client, options, say);
  await readPriceList(options, chosen.picked.length);
  const results = await estimatePicked(client, options, chosen.picked, say);
  return buildEstimate(options, chosen, results);
}
