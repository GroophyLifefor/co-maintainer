/** Whether a repository's policy lets a pull request be reviewed, and the
 * payload readers that decision needs. The webhook asks it when an event
 * arrives and the review job asks it again, so it imports neither. */
import { getRepo } from "../store/repos.ts";
import type { RepoRow } from "../store/rows.ts";
import { readConfig } from "../config.ts";
import {
  evaluatePolicy,
  legacyPolicy,
  parsePolicy,
  type ReviewPolicy,
} from "./review_policy.ts";

/** The policy that governs a repository. A repository pinned to `"legacy"`, and
 * one with nothing stored and no server default, follow the three old
 * switches. A stored value that no longer parses does too, so a bad edit
 * degrades to today's behavior rather than to a silent stop. */
export function policySource(row: RepoRow): {
  policy: ReviewPolicy;
  /** True when the three old switches are what decides. */
  legacy: boolean;
} {
  const switches = { policy: legacyPolicy(row), legacy: true };
  let value: unknown;
  if (row.review_policy_json !== null) {
    try {
      value = JSON.parse(row.review_policy_json);
    } catch {
      return switches;
    }
    if (value === "legacy") return switches;
  } else {
    value = readConfig().reviewPolicy;
    if (value === undefined) return switches;
  }
  const parsed = parsePolicy(value);
  return parsed.ok ? { policy: parsed.value, legacy: false } : switches;
}

export function policyForRepo(row: RepoRow): ReviewPolicy {
  return policySource(row).policy;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function asBool(value: unknown): boolean {
  return value === true;
}

export function isBot(user: Record<string, unknown> | undefined): boolean {
  if (!user) return false;
  if (asString(user.type) === "Bot") return true;
  const login = asString(user.login) ?? "";
  return login.endsWith("[bot]");
}

export function labelNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((label) => asString(asRecord(label)?.name))
    .filter((name): name is string => Boolean(name));
}

/** The policy facts a pull request object carries. `fork` is true when the head
 * lives in another repository, or in none because the fork was deleted. */
export function pullRequestFacts(
  pr: Record<string, unknown> | undefined,
  repo: string,
): {
  association?: string;
  fork?: boolean;
  labels?: string[];
  targetBranch?: string;
} {
  const head = asRecord(pr?.head);
  const headRepo = asString(asRecord(head?.repo)?.full_name);
  return {
    association: asString(pr?.author_association),
    fork: head ? headRepo?.toLowerCase() !== repo.toLowerCase() : undefined,
    labels: labelNames(pr?.labels),
    targetBranch: asString(asRecord(pr?.base)?.ref),
  };
}

/** A comment request is decided from the issue payload, which says nothing
 * about the fork, the target branch or the size. The review job asks again
 * with the pull request it fetched, so a comment can never get past the size
 * cap or a rule that a label request would hit. Returns why the review must
 * not run, or undefined. */
export function requestedReviewBlocked(
  repo: string,
  pr: Record<string, unknown>,
): string | undefined {
  const row = getRepo(repo);
  if (!row || row.active !== 1) return "repo-not-active";
  const config = readConfig();
  const maxDiffLines =
    config.repos?.[repo]?.maxPullRequestChangeLines ??
    config.defaults?.maxPullRequestChangeLines;
  const changedLines =
    (asNumber(pr.additions) ?? 0) + (asNumber(pr.deletions) ?? 0);
  if (maxDiffLines !== undefined && changedLines > maxDiffLines) {
    return "diff-too-large";
  }
  const decision = evaluatePolicy(policyForRepo(row), {
    ...pullRequestFacts(pr, repo),
    draft: asBool(pr.draft),
    bot: isBot(asRecord(pr.user)),
    changedLines,
  });
  return decision.action === "skip" ? decision.reason : undefined;
}
