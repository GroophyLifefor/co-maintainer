/** The GitHub Action's serverless mode: a local review and `init` on the runner.
 *
 * `scripts/action_run.sh` sets `CM_SERVERLESS=1` and points the config and the
 * repos directory at a throwaway folder. What `init` learned about the
 * repository is kept in its `co-maintainer-state` branch: the guide files at
 * the root, with the same names the repos directory uses, and the findings of
 * each reviewed pull request in `reviews/pr-<number>.json`. Every write
 * leaves the branch with one commit. */
import { createHash } from "node:crypto";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { reposDir } from "../config.ts";
import { CliError, EXIT_RUNTIME } from "../errors.ts";
import { runCommand } from "../pr/checkout.ts";
import {
  DETAILED_GUIDE_FILE,
  GUIDE_FILE,
  INSTRUCTIONS_FILE,
  parseRules,
  RULES_FILE,
} from "../knowledge/rules.ts";
import type { ResolvedFinding, StoredFinding } from "../review/carry_over.ts";
import {
  normalizeBody,
  normalizePath,
  type Revision,
  type RevisionFile,
} from "../review/revision.ts";
import { type PreviousRun, storedFindings } from "../review/review_carry.ts";
import { writeTextFileAtomic } from "../util/atomic.ts";
import { getEnv, isNotFound, mkdir, readTextFile } from "../util/runtime.ts";

export const STATE_BRANCH = "co-maintainer-state";

export const INIT_LINE =
  "Run the co-maintainer init workflow to teach the review this repository.";

/** What `init` writes to the branch. `INSTRUCTIONS.md` goes with `RULES.json`,
 * whose instruction rules come from it. */
const INIT_FILES = [
  GUIDE_FILE,
  DETAILED_GUIDE_FILE,
  INSTRUCTIONS_FILE,
  RULES_FILE,
];

export const STATE_FILES = [
  GUIDE_FILE,
  DETAILED_GUIDE_FILE,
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

const REF = `refs/heads/${STATE_BRANCH}`;

/** The branch's commit, fetched into the checkout, or `null` when there is no
 * state branch. */
async function fetchStateHead(
  root: string,
  remote: string,
  run: typeof runCommand,
): Promise<string | null> {
  const listed = await run(
    "git",
    ["ls-remote", "--exit-code", remote, REF],
    root,
  );
  // 2 is git's "no matching ref".
  if (listed.code === 2) return null;
  if (listed.code !== 0) throw unreadable(listed.stderr);
  const fetched = await run("git", ["fetch", "--no-tags", remote, REF], root);
  if (fetched.code !== 0) throw unreadable(fetched.stderr);
  const head = await run("git", ["rev-parse", "FETCH_HEAD"], root);
  if (head.code !== 0) throw unreadable(head.stderr);
  return head.stdout.trim();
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
  const head = await fetchStateHead(root, remote, run);
  if (head === null) return [];
  const directory = `${reposDir()}/${repo}`;
  await mkdir(directory, { recursive: true });
  const loaded: string[] = [];
  let builtAt = new Date(0);
  for (const name of STATE_FILES) {
    const shown = await run("git", ["show", `${head}:${name}`], root);
    if (shown.code !== 0) continue;
    await writeTextFileAtomic(`${directory}/${name}`, shown.stdout);
    loaded.push(name);
    const rules = name === RULES_FILE ? parseRules(shown.stdout) : null;
    const at = rules ? new Date(rules.builtAt) : null;
    if (at && !Number.isNaN(at.getTime())) builtAt = at;
  }
  // A review takes the files' time as the time the guides were built, and
  // drops carried findings older than that. The copy made just now is not a
  // rebuild, so the files get the time `init` wrote in `RULES.json`.
  for (const name of loaded) {
    await utimes(`${directory}/${name}`, builtAt, builtAt);
  }
  return loaded;
}

/** `null` removes the file from the branch. Files not named are kept. */
export type StateChanges = Record<string, string | null>;

const IDENTITY = {
  GIT_AUTHOR_NAME: "co-maintainer",
  GIT_AUTHOR_EMAIL: "noreply@co-maintainer.com",
  GIT_COMMITTER_NAME: "co-maintainer",
  GIT_COMMITTER_EMAIL: "noreply@co-maintainer.com",
};

/** The branch's tree with `changes` applied, as one commit with no parent. */
async function stateCommit(
  root: string,
  head: string | null,
  changes: StateChanges,
  message: string,
  run: typeof runCommand,
): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), "cm-state-"));
  try {
    // An index of its own, so the checkout's index is never touched.
    const env = { ...IDENTITY, GIT_INDEX_FILE: join(scratch, "index") };
    const git = async (...args: string[]) => {
      const result = await run("git", args, root, env);
      if (result.code !== 0) throw new Error(result.stderr.trim());
      return result.stdout.trim();
    };
    await git("read-tree", head ?? "--empty");
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) {
        await git("update-index", "--force-remove", "--", path);
        continue;
      }
      const file = join(scratch, "blob");
      await writeFile(file, content);
      const blob = await git("hash-object", "-w", "--no-filters", file);
      await git(
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob},${path}`,
      );
    }
    const tree = await git("write-tree");
    return await git("commit-tree", tree, "-m", message);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Replaces the branch with one commit that holds `changes` on top of its
 * files. The push names the head it was built on, so it fails when another
 * run wrote in between, and is then made once more on the new head. */
export async function writeStateBranch(
  root: string,
  remote: string,
  changes: StateChanges,
  message: string,
  run: typeof runCommand = runCommand,
): Promise<void> {
  let head = await fetchStateHead(root, remote, run);
  for (let attempt = 1; ; attempt++) {
    const commit = await stateCommit(root, head, changes, message, run);
    const pushed = await run(
      "git",
      [
        "push",
        `--force-with-lease=${REF}:${head ?? ""}`,
        remote,
        `${commit}:${REF}`,
      ],
      root,
    );
    if (pushed.code === 0) return;
    const now = await fetchStateHead(root, remote, run);
    // The same head means the push was refused for another reason.
    if (attempt > 1 || now === head) {
      throw new Error(
        `Could not write the ${STATE_BRANCH} branch: ${pushed.stderr.trim()}`,
      );
    }
    head = now;
  }
}

/** What `init` left in the repos directory, as changes to the branch. A file
 * it did not write, or removed, leaves the branch too. */
export async function initChanges(repo: string): Promise<StateChanges> {
  const changes: StateChanges = {};
  for (const name of INIT_FILES) {
    try {
      changes[name] = await readTextFile(`${reposDir()}/${repo}/${name}`);
    } catch (error) {
      // Only a missing file leaves the branch. Any other failure stops the
      // write, so a guide is never deleted because it could not be read.
      if (!isNotFound(error)) throw error;
      changes[name] = null;
    }
  }
  return changes;
}

/** A file of the reviewed diff, with a hash of its patch in place of the
 * patch, so the diff is not copied to the branch. An open finding still keeps
 * the lines it points at. */
type StateFile = Omit<RevisionFile, "patch"> & { patchHash: string };

type StateFinding = StoredFinding & { state: ResolvedFinding["state"] };

/** `reviews/pr-<number>.json`: what the last review of one pull request
 * found. `open` is a finding an earlier review already had. */
export type PullState = {
  version: 1;
  headSha: string;
  guideBuiltAt: string | null;
  files: StateFile[];
  visiblePaths: string[];
  findings: StateFinding[];
};

export function pullStatePath(prNumber: number): string {
  return `reviews/pr-${prNumber}.json`;
}

/** The pull request a serverless review is for, when the Action said. */
export function serverlessPullNumber(): number | null {
  const value = getEnv("CM_PR_NUMBER") ?? "";
  return /^[1-9]\d*$/.test(value) ? Number(value) : null;
}

function patchHash(patch: string): string {
  return createHash("sha256").update(normalizeBody(patch)).digest("hex");
}

type Check = (value: unknown) => boolean;

const text: Check = (value) => typeof value === "string";
const count: Check = (value) => typeof value === "number";
const flag: Check = (value) => typeof value === "boolean";
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const shape =
  (fields: Record<string, Check>): Check =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.entries(fields).every(([key, check]) =>
      check((value as Record<string, unknown>)[key]),
    );

/** Every field the next review reads, so a state that was edited by hand or
 * cut short is dropped whole and never half used. */
const isPullState = shape({
  version: (value) => value === 1,
  headSha: text,
  guideBuiltAt: orNull(text),
  visiblePaths: listOf(text),
  files: listOf(
    shape({
      path: text,
      previousPath: orNull(text),
      status: text,
      binary: flag,
      additions: count,
      deletions: count,
      patchHash: text,
    }),
  ),
  findings: listOf(
    shape({
      id: text,
      path: orNull(text),
      lineFrom: orNull(count),
      lineTo: orNull(count),
      title: text,
      bodyMd: text,
      anchorText: orNull(text),
      severity: text,
      firstSeenReviewId: orNull(text),
      // Only the states a review writes: any other would be read as an
      // earlier open finding.
      state: (value) =>
        value === "new" || value === "open" || value === "closed",
      replies: optional(listOf(text)),
      references: optional(listOf(shape({ kind: text }))),
    }),
  ),
});

/** Far above what one pull request's findings take, so only a file that was
 * written by hand or grew by mistake is refused before it is read. */
export const MAX_PULL_STATE_BYTES = 4 * 1024 * 1024;

/** `null` on the first review of the pull request. A file that cannot be read
 * as a state, or is larger than {@link MAX_PULL_STATE_BYTES}, counts as none,
 * and the next write replaces it. */
export async function loadPullState(
  root: string,
  remote: string,
  prNumber: number,
  run: typeof runCommand = runCommand,
): Promise<PullState | null> {
  const head = await fetchStateHead(root, remote, run);
  if (head === null) return null;
  const blob = `${head}:${pullStatePath(prNumber)}`;
  const size = await run("git", ["cat-file", "-s", blob], root);
  if (size.code !== 0) return null;
  const bytes = Number(size.stdout.trim());
  if (!Number.isSafeInteger(bytes) || bytes > MAX_PULL_STATE_BYTES) {
    return null;
  }
  const shown = await run("git", ["show", blob], root);
  if (shown.code !== 0) return null;
  return parsePullState(shown.stdout);
}

/** `null` when `text` is not a whole state. */
export function parsePullState(text: string): PullState | null {
  try {
    const state: unknown = JSON.parse(text);
    return isPullState(state) ? (state as PullState) : null;
  } catch {
    return null;
  }
}

/** A stored state keeps a hash in place of each patch. A file whose patch is
 * the one reviewed then gets the current patch back. Any other keeps what it
 * had, which no patch equals, so it counts as changed. A patch from `git diff`
 * ends with a newline and one from GitHub's API does not, and either side may
 * have written the hash. */
export function restorePatches(
  files: RevisionFile[],
  revision: Revision,
): RevisionFile[] {
  const current = new Map(
    revision.files.map((file) => [normalizePath(file.path), file.patch]),
  );
  return files.map((file) => {
    const patch = current.get(normalizePath(file.path));
    if (patch === undefined) return file;
    const body = patch.replace(/\n+$/, "");
    return [body, `${body}\n`].some((form) => patchHash(form) === file.patch)
      ? { ...file, patch }
      : file;
  });
}

/** The stored state as the carry-over reads it. */
export function previousFromState(
  state: PullState,
  revision: Revision,
): PreviousRun {
  return {
    files: restorePatches(
      state.files.map(({ patchHash: hash, ...file }) => ({
        ...file,
        patch: hash,
      })),
      revision,
    ),
    visiblePaths: state.visiblePaths,
    findings: state.findings
      .filter((finding) => finding.state !== "closed")
      .map(({ state: _, ...finding }) => finding),
    guideBuiltAt: state.guideBuiltAt,
  };
}

/** The state after one review: the findings that are live, and those this
 * review closed. Findings closed earlier are not kept, so the file does not
 * grow with every round. */
export function nextPullState(input: {
  headSha: string;
  guideBuiltAt: string | null;
  files: RevisionFile[];
  visiblePaths: Iterable<string>;
  resolved: ResolvedFinding[];
}): PullState {
  const closedNow = input.resolved
    .filter((row) => row.state === "closed")
    .map((row) => ({
      // The id it was stored under, not the one this round gave it.
      id: row.carriedFromId ?? row.id,
      path: row.path,
      lineFrom: row.lineFrom,
      lineTo: row.lineTo,
      title: row.title,
      bodyMd: row.bodyMd,
      // Only an open finding is looked for again, so a closed one does not
      // keep its lines of code.
      anchorText: null,
      severity: row.severity,
      firstSeenReviewId: row.firstSeenReviewId,
      state: row.state,
    }));
  const live = new Map(input.resolved.map((row) => [row.id, row.state]));
  return {
    version: 1,
    headSha: input.headSha,
    guideBuiltAt: input.guideBuiltAt,
    files: input.files.map(({ patch, ...file }) => ({
      ...file,
      patchHash: patchHash(patch),
    })),
    visiblePaths: [...input.visiblePaths],
    findings: [
      ...storedFindings(input.resolved).map((finding) => ({
        ...finding,
        state: live.get(finding.id)!,
      })),
      ...closedNow,
    ],
  };
}
