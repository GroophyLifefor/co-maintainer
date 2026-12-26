import {
  LEARNED_PRS_FILE,
  parseLearnedPrs,
} from "../../src/knowledge/learned_prs.ts";

/** The guide a run reviews with must not have learned from the gold pull
 * requests: their human review comments are the answers the run is scored
 * against. `init --exclude-pr` leaves them out, and the build writes the
 * numbers it learned from to `LEARNED_PRS.json`, which this checks. */

/** Every pull request with a gold row, per repository, ascending. The whole
 * dataset counts, not only the rows a `--repo` run selected. */
export function goldPrsByRepo<T extends { pr: number }>(
  rows: T[],
  repoOf: (row: T) => string,
): Map<string, number[]> {
  const byRepo = new Map<string, Set<number>>();
  for (const row of rows) {
    const name = repoOf(row);
    const set = byRepo.get(name) ?? new Set<number>();
    set.add(row.pr);
    byRepo.set(name, set);
  }
  return new Map(
    [...byRepo].map(([name, set]) => [name, [...set].sort((a, b) => a - b)]),
  );
}

/** The init the benchmark asks for: the same window as before, without the
 * gold pull requests. */
export function initCommand(repo: string, gold: number[]): string {
  return `npm run init -- ${repo} --max-pr-months=6 --exclude-pr=${gold.join(",")} --log-time --env=.env`;
}

export type LeakageResult = {
  repo: string;
  goldPrs: number[];
  learnedPrs: number;
};

/** Checks one repository's `LEARNED_PRS.json` text (`undefined` when the file
 * is missing). Throws a message naming the repository, the gold pull requests
 * found and the commands to build the guide again. */
export function checkLearnedPrs(
  repo: string,
  dir: string,
  gold: number[],
  text: string | undefined,
): LeakageResult {
  const again = (why: string, found: number[]): Error => {
    const numbers = (prs: number[]) => prs.map((pr) => `#${pr}`).join(", ");
    const foundLine =
      found.length > 0
        ? `\n  Gold PRs the guide learned from: ${numbers(found)}`
        : "";
    return new Error(
      `Leakage check failed for ${repo}: ${why}.${foundLine}\n` +
        `  Gold PRs of ${repo}: ${numbers(gold)}\n` +
        `  Build the guide again without the gold PRs (not timed):\n` +
        `  node main.ts clear ${repo}\n  ${initCommand(repo, gold)}`,
    );
  };
  const path = `${dir}/${LEARNED_PRS_FILE}`;
  if (text === undefined) {
    throw again(
      `${path} is missing, so which PRs the guide learned from is unknown`,
      [],
    );
  }
  const list = parseLearnedPrs(text);
  if (!list) {
    throw again(`${path} is not a list of PR numbers`, []);
  }
  const learned = new Set(list.prs);
  const found = gold.filter((pr) => learned.has(pr));
  if (found.length > 0) {
    throw again(`the guide learned from ${found.length} gold PRs`, found);
  }
  if (!list.complete) {
    throw again(
      `${path} is not complete: the guide was built on an earlier build that left no list`,
      [],
    );
  }
  return { repo, goldPrs: gold, learnedPrs: list.prs.length };
}
