import { resolveDefaultBranchName } from "../git/default_branch.ts";
import type { CommandResult, Run } from "../pr/checkout.ts";
import {
  normalizePath,
  type Revision,
  type RevisionFile,
} from "../review/revision.ts";
import {
  parseNameStatusZ,
  parseNumstatZ,
  type NameStatusEntry,
  type NumstatEntry,
  pathsMissingPatches,
  splitDiffPatches,
} from "./git_parse.ts";
import {
  revisionFileFromUntracked,
  type UntrackedWarning,
} from "./git_untracked.ts";
import { ReviewCliError } from "./git_ops.ts";

const diffEnv = ["-c", "core.quotePath=false"];

const unifiedDiffArgs = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "-M",
  "--unified=3",
];

/** Single-file unified patch when bulk `git diff` did not map a path. */
export async function perFileUnifiedPatch(
  cwd: string,
  base: string,
  path: string,
  run: Run,
  to?: string,
): Promise<string> {
  const result = await run(
    "git",
    [...diffEnv, ...unifiedDiffArgs, base, ...(to ? [to] : []), "--", path],
    cwd,
  );
  if (result.code !== 0 || !result.stdout.trim()) return "";
  const map = splitDiffPatches(result.stdout);
  return map.get(path) ?? map.values().next().value ?? "";
}

export async function mergeBase(
  cwd: string,
  baseRef: string,
  remote: string,
  run: Run,
): Promise<string> {
  const result = await run(
    "git",
    [...diffEnv, "merge-base", baseRef, "HEAD"],
    cwd,
  );
  if (result.code === 0 && result.stdout.trim()) {
    return result.stdout.trim();
  }
  const shallow = await run(
    "git",
    ["rev-parse", "--is-shallow-repository"],
    cwd,
  );
  if (shallow.stdout.trim() === "true") {
    await run("git", ["fetch", "--quiet", "--unshallow", remote], cwd);
    const retry = await run(
      "git",
      [...diffEnv, "merge-base", baseRef, "HEAD"],
      cwd,
    );
    if (retry.code === 0 && retry.stdout.trim()) return retry.stdout.trim();
  }
  throw new ReviewCliError(
    "no_merge_base",
    "Could not find a merge base between HEAD and the target branch.",
  );
}

export async function resolveBaseRef(
  cwd: string,
  remote: string,
  toBranch: string | undefined,
  run: Run,
): Promise<{ ref: string; label: string }> {
  let branch = toBranch;
  if (!branch) {
    branch = await resolveDefaultBranchName(cwd, remote, run);
  }
  if (!branch) {
    throw new ReviewCliError(
      "base_not_found",
      "Could not determine the default branch.",
      "--to-branch=<name>",
    );
  }
  const ref = `refs/remotes/${remote}/${branch}`;
  const verify = await run("git", ["rev-parse", "--verify", ref], cwd);
  if (verify.code !== 0) {
    await run("git", ["fetch", "--quiet", remote, branch], cwd);
  }
  const again = await run("git", ["rev-parse", "--verify", ref], cwd);
  if (again.code !== 0) {
    throw new ReviewCliError(
      "base_not_found",
      `Could not resolve ${remote}/${branch}.`,
      "--to-branch=<name>",
    );
  }
  return { ref, label: `${remote}/${branch}` };
}

export type LocalRevisionBuild = {
  revision: Revision;
  warnings: UntrackedWarning[];
};

type RevisionDiffs = {
  nameStatus: CommandResult;
  numstat: CommandResult;
  unified: CommandResult;
};

type ParsedDiffs = {
  statuses: NameStatusEntry[];
  stats: Map<string, NumstatEntry>;
  patches: Map<string, string>;
  needsPerFile: Set<string>;
};

async function runRevisionDiffs(
  cwd: string,
  refs: string[],
  run: Run,
): Promise<RevisionDiffs> {
  const nameStatus = await run(
    "git",
    [
      ...diffEnv,
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      "--name-status",
      "-z",
      ...refs,
    ],
    cwd,
  );
  const numstat = await run(
    "git",
    [
      ...diffEnv,
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      "--numstat",
      "-z",
      ...refs,
    ],
    cwd,
  );
  const unified = await run(
    "git",
    [...diffEnv, ...unifiedDiffArgs, ...refs],
    cwd,
  );
  return { nameStatus, numstat, unified };
}

/** A failed name-status diff ends the read. A failed unified diff leaves no
 * bulk patches, so every file that is not removed needs a diff of its own. */
function readRevisionDiffs({
  nameStatus,
  numstat,
  unified,
}: RevisionDiffs): ParsedDiffs {
  if (nameStatus.code !== 0) {
    throw new ReviewCliError("internal", "git diff failed.");
  }
  const statuses = parseNameStatusZ(nameStatus.stdout);
  const stats = parseNumstatZ(numstat.stdout);
  const patches =
    unified.code === 0
      ? splitDiffPatches(unified.stdout)
      : new Map<string, string>();
  const needsPerFile = new Set(
    unified.code !== 0
      ? statuses.filter((e) => e.status !== "removed").map((e) => e.path)
      : pathsMissingPatches(statuses, patches),
  );
  return { statuses, stats, patches, needsPerFile };
}

async function buildDiffFiles(
  cwd: string,
  mergeBaseSha: string,
  { statuses, stats, patches, needsPerFile }: ParsedDiffs,
  run: Run,
  to?: string,
): Promise<RevisionFile[]> {
  const files: RevisionFile[] = [];
  for (const entry of statuses) {
    const stat = stats.get(entry.path);
    const file: RevisionFile = {
      path: normalizePath(entry.path),
      previousPath: entry.previousPath
        ? normalizePath(entry.previousPath)
        : null,
      status: entry.status,
      binary: stat?.binary ?? false,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      patch: patches.get(entry.path) ?? "",
    };
    if (
      needsPerFile.has(entry.path) &&
      file.status !== "removed" &&
      !file.binary
    ) {
      file.patch = await perFileUnifiedPatch(
        cwd,
        mergeBaseSha,
        entry.path,
        run,
        to,
      );
    }
    files.push(file);
  }
  return files;
}

/** Untracked files that are not already among `trackedFiles`. */
async function readUntrackedFiles(
  cwd: string,
  trackedFiles: RevisionFile[],
  run: Run,
): Promise<{ files: RevisionFile[]; warnings: UntrackedWarning[] }> {
  const files: RevisionFile[] = [];
  const warnings: UntrackedWarning[] = [];
  const tracked = new Set(trackedFiles.map((f) => f.path));
  const untracked = await run(
    "git",
    [...diffEnv, "ls-files", "--others", "--exclude-standard", "-z"],
    cwd,
  );
  if (untracked.code !== 0 || !untracked.stdout) return { files, warnings };
  for (const rel of untracked.stdout.split("\0").filter(Boolean)) {
    const path = normalizePath(rel);
    if (tracked.has(path)) continue;
    tracked.add(path);
    const result = await revisionFileFromUntracked(cwd, rel);
    if ("warning" in result) {
      warnings.push(result.warning);
      continue;
    }
    files.push(result.file);
  }
  return { files, warnings };
}

function localRevision(files: RevisionFile[], baseLabel: string): Revision {
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    title: "",
    description: "",
    baseLabel,
    producer: "local",
  };
}

/** The diff from `mergeBaseSha` to the working tree, untracked files
 * included. With `to`, the diff between two commits instead, which is what a
 * push review sends: nothing in the working tree is part of a push. */
export async function buildLocalRevision(
  cwd: string,
  mergeBaseSha: string,
  baseLabel: string,
  run: Run,
  to?: string,
): Promise<LocalRevisionBuild> {
  // `git diff <base>` compares with the working tree, `git diff <base> <to>`
  // compares two commits. Every call below takes the same refs.
  const refs = to ? [mergeBaseSha, to] : [mergeBaseSha];
  const diffs = await runRevisionDiffs(cwd, refs, run);
  const parsed = readRevisionDiffs(diffs);
  const files = await buildDiffFiles(cwd, mergeBaseSha, parsed, run, to);
  const untracked = to
    ? { files: [], warnings: [] }
    : await readUntrackedFiles(cwd, files, run);
  return {
    revision: localRevision([...files, ...untracked.files], baseLabel),
    warnings: untracked.warnings,
  };
}
