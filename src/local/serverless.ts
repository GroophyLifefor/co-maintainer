/** The GitHub Action's serverless mode: a local review on the runner.
 *
 * `scripts/action_run.sh` sets `CM_SERVERLESS=1` and points the config and the
 * repos directory at a throwaway folder. What `init` learned about the
 * repository is read from its `co-maintainer-state` branch, with the same file
 * names the repos directory uses, at the root of the branch. */
import { reposDir } from "../config.ts";
import { CliError, EXIT_RUNTIME } from "../errors.ts";
import { runCommand } from "../pr/checkout.ts";
import { INSTRUCTIONS_FILE, RULES_FILE } from "../knowledge/rules.ts";
import { writeTextFileAtomic } from "../util/atomic.ts";
import { getEnv, mkdir } from "../util/runtime.ts";

export const STATE_BRANCH = "co-maintainer-state";

export const INIT_LINE =
  "Run the co-maintainer init workflow to teach the review this repository.";

export const STATE_FILES = [
  "PR_REVIEW_GUIDE.md",
  "PR_REVIEW_DETAILED_GUIDE.md",
  "CODEBASE.md",
  "SKILL.md",
  INSTRUCTIONS_FILE,
  RULES_FILE,
];

export function isServerless(): boolean {
  return getEnv("CM_SERVERLESS") === "1";
}

function unreadable(detail: string): CliError {
  return new CliError(
    "state_branch_unreadable",
    `Could not read the ${STATE_BRANCH} branch: ${detail.trim()}`,
    undefined,
    EXIT_RUNTIME,
  );
}

/** Copies the state branch's guide files into the repos directory and returns
 * their names. An empty list means there is no state branch. A branch that
 * exists and cannot be read is an error, so a review never runs without the
 * rules by accident. */
export async function loadStateBranch(
  root: string,
  remote: string,
  repo: string,
  run: typeof runCommand = runCommand,
): Promise<string[]> {
  const ref = `refs/heads/${STATE_BRANCH}`;
  const listed = await run(
    "git",
    ["ls-remote", "--exit-code", remote, ref],
    root,
  );
  // 2 is git's "no matching ref".
  if (listed.code === 2) return [];
  if (listed.code !== 0) throw unreadable(listed.stderr);
  const fetched = await run("git", ["fetch", "--no-tags", remote, ref], root);
  if (fetched.code !== 0) throw unreadable(fetched.stderr);
  const directory = `${reposDir()}/${repo}`;
  await mkdir(directory, { recursive: true });
  const loaded: string[] = [];
  for (const name of STATE_FILES) {
    const shown = await run("git", ["show", `FETCH_HEAD:${name}`], root);
    if (shown.code !== 0) continue;
    await writeTextFileAtomic(`${directory}/${name}`, shown.stdout);
    loaded.push(name);
  }
  return loaded;
}
