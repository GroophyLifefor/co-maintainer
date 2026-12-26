/** `LEARNED_PRS.json`: the pull request numbers a build learned from.
 *
 * Written beside the guides by every `init` and `sync`, under the knowledge
 * lock with them. A build is not only what it read this time: the last
 * build's rules reach the guide prompt and a guide the AI could not rewrite is
 * kept. So a build on top of an earlier one adds the earlier list, and when
 * that earlier build left no list the file says it is not complete. A reader
 * that must know no pull request reached the guides (a benchmark leaving its
 * gold pull requests out) trusts only a complete list. */

export const LEARNED_PRS_FILE = "LEARNED_PRS.json";

export type LearnedPrs = {
  /** Ascending, no repeats. */
  prs: number[];
  /** False when an earlier build this one rests on left no list. */
  complete: boolean;
};

/** This build's list: the numbers it read, plus the earlier build's when
 * there was one. `priorBuild` is whether guides, rules or a skill from an
 * earlier build were on disk when this one started. */
export function learnedPrs(
  read: number[],
  priorBuild: boolean,
  prior: LearnedPrs | undefined,
): LearnedPrs {
  const numbers = new Set(read);
  if (priorBuild && prior) {
    for (const pr of prior.prs) numbers.add(pr);
  }
  return {
    prs: [...numbers].sort((a, b) => a - b),
    complete: !priorBuild || (prior?.complete ?? false),
  };
}

/** The file's contents, or `undefined` when it is not a list this module
 * wrote. */
export function parseLearnedPrs(text: string): LearnedPrs | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { prs, complete } = value as Record<string, unknown>;
  if (
    !Array.isArray(prs) ||
    !prs.every((pr) => Number.isInteger(pr) && (pr as number) > 0) ||
    typeof complete !== "boolean"
  ) {
    return undefined;
  }
  return { prs: prs as number[], complete };
}

export function formatLearnedPrs(list: LearnedPrs): string {
  return `${JSON.stringify(list, null, 2)}\n`;
}
