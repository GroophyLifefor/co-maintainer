/** When a round of the `smart` review scope reads the whole pull request, and
 * the sentence that says which it read and why. Fixed rules decide, so the
 * same input always gives the same answer. `docs/md/review.md`
 * ("Smart scope") writes them down. */
import type { Json } from "../types.ts";
import type { CoverageGap, DifferenceReason } from "./coverage_gaps.ts";
import { differenceReasonText } from "./coverage_gaps.ts";
import { normalizePath, revisionFilesEquivalent } from "./revision.ts";
import type { RevisionFile } from "./revision.ts";

/** Why a round reads the whole pull request. */
export type WholeReason =
  | "asked"
  | "first"
  | "blocked"
  | "guide"
  | "companion"
  | "unread"
  | "half"
  /** The pull request has this many files, and the push touches code, or
   * rewrote history so that what it touched is not known. */
  | { largePull: number; rewritten: boolean }
  | { difference: DifferenceReason; since: string };

/** The reasons known before the changes since the last review are read. */
export function wholeReasonBefore(input: {
  /** The head the last review read. Absent on the first review. */
  sinceCommit?: string;
  guideRebuilt: boolean;
  companionChanged: boolean;
  /** What earlier rounds left out. A file the model never got is not a
   * reason: the next incremental round sends it again. */
  gaps: CoverageGap[];
  /** A blocking finding was open after the last review. */
  blocked: boolean;
}): WholeReason | undefined {
  if (!input.sinceCommit) return "first";
  if (input.blocked) return "blocked";
  if (input.guideRebuilt) return "guide";
  if (input.companionChanged) return "companion";
  if (input.gaps.some((gap) => gap.kind !== "file")) return "unread";
  return undefined;
}

/** What a push changed in this pull request since the last review: the
 * comparison's files without those a merge of the base branch brought, and
 * the files that differ from what the last round stored but that the
 * comparison does not list, as after a force push. A file that is no longer
 * in the pull request is marked `left`. */
export function pullChanges(input: {
  compared: Json[];
  /** The pull request's files as the last round stored them. */
  before: RevisionFile[];
  /** The pull request's files now. */
  now: RevisionFile[];
}): Json[] {
  const byPath = (files: RevisionFile[]) =>
    new Map(files.map((file) => [normalizePath(file.path), file]));
  const before = byPath(input.before);
  const now = byPath(input.now);
  const listed = new Set<string>();
  const changes: Json[] = [];
  for (const file of input.compared) {
    const paths = [file.filename, file.previous_filename]
      .filter((path) => typeof path === "string")
      .map((path) => normalizePath(path as string));
    for (const path of paths) listed.add(path);
    if (!paths.some((path) => before.has(path) || now.has(path))) continue;
    changes.push(now.has(paths[0]!) ? file : { ...file, left: true });
  }
  // With nothing stored there is nothing to hold the comparison against.
  if (before.size === 0) return changes;
  const stored = (file: RevisionFile) => ({
    filename: file.path,
    status: file.status,
    changes: file.additions + file.deletions,
  });
  for (const [path, file] of before) {
    if (!now.has(path) && !listed.has(path)) {
      changes.push({ ...stored(file), left: true });
    }
  }
  for (const [path, file] of now) {
    const earlier = before.get(path);
    if (listed.has(path)) continue;
    if (earlier && revisionFilesEquivalent(earlier, file)) continue;
    changes.push({ ...stored(file), patch: file.patch });
  }
  return changes;
}

type Counted = { filename?: unknown; changes?: unknown };

/** Whether the changes since the last review are at least half of the pull
 * request's changed lines, so reading the whole of it costs at most about
 * twice as much. A file the comparison lists but the pull request does not,
 * such as one a merge of the base branch brought, is not counted. */
export function mostlyNew(compared: Counted[], pull: Counted[]): boolean {
  const names = new Set(pull.map((file) => String(file.filename)));
  const lines = (files: Counted[]) =>
    files.reduce((sum, file) => sum + (Number(file.changes) || 0), 0);
  const total = lines(pull);
  const fresh = lines(
    compared.filter((file) => names.has(String(file.filename))),
  );
  return total > 0 && fresh * 2 >= total;
}

/** From this many files on, a push that touches code reads the whole pull
 * request. */
export const LARGE_PULL_FILES = 20;

const PROSE = /\.(md|mdx|markdown|rst|adoc)$/i;
const SLASH_COMMENTS =
  /\.([cm]?[jt]sx?|java|[ch]|cc|cpp|hpp|cs|go|rs|swift|kt|scala|php)$/i;
const HASH_COMMENTS = /\.(py|rb|sh|ya?ml|toml)$/i;

/** Whether a changed line of `path` is blank or a comment. The line that
 * opens or closes a block comment is not, since it can switch code off, and
 * neither is a comment a compiler reads, such as `//go:` or `// @ts-`. */
function commentLine(path: string, line: string): boolean {
  const code = line.trim();
  if (!code) return true;
  if (HASH_COMMENTS.test(path)) {
    return code.startsWith("#") && !code.startsWith("#!");
  }
  if (!SLASH_COMMENTS.test(path)) return false;
  if (code.startsWith("//")) return !/^\/\/(go:|\/\s*<|\s*[@+#])/.test(code);
  if (code.startsWith("/*")) return code.indexOf("*/") === code.length - 2;
  return /^\*(\s|$)/.test(code) && !code.includes("*/");
}

/** Whether a push changed only prose files and comment lines. A change whose
 * lines are not given, such as a binary file or a plain rename, is not. */
export function onlyText(changes: Json[]): boolean {
  return changes.every((file) => {
    const path = String(file.filename ?? "");
    const before = file.previous_filename;
    if (PROSE.test(path)) {
      return typeof before !== "string" || PROSE.test(before);
    }
    if (typeof file.patch !== "string" || file.status === "renamed") {
      return false;
    }
    return file.patch
      .split("\n")
      .filter((line) => line.startsWith("+") || line.startsWith("-"))
      .every((line) => commentLine(path, line.slice(1)));
  });
}

function wholeText(reason: WholeReason): string {
  if (typeof reason === "object" && "largePull" in reason) {
    const push = reason.rewritten
      ? "its history was rewritten"
      : "more than text and comments changed";
    return `it has ${reason.largePull} files, ${LARGE_PULL_FILES} or more, and ${push} since the last review`;
  }
  if (typeof reason === "object") {
    return `the changes since ${reason.since.slice(0, 7)} could not be read, because ${differenceReasonText(reason.difference)}`;
  }
  switch (reason) {
    case "asked":
      return "a review of the whole pull request was asked for";
    case "first":
      return "this is its first review";
    case "blocked":
      return "a blocking finding was open after the last review";
    case "guide":
      return "the review guide was rebuilt since the last review";
    case "companion":
      return "a companion pull request changed";
    case "unread":
      return "an earlier round left findings or changes unread";
    case "half":
      return "at least half of its changed lines are new since the last review";
  }
}

/** The line a review of a `smart` repository shows. `whole` is absent when
 * the round read only what changed since `sinceCommit`, and `changes` then
 * says why that was enough. */
export function smartScopeNote(
  whole: WholeReason | undefined,
  sinceCommit: string | undefined,
  changes = "no file of this pull request changed since then",
): string {
  return whole
    ? `Smart scope: this round read the whole pull request, because ${wholeText(whole)}.`
    : `Smart scope: this round read only what changed since ${(sinceCommit ?? "").slice(0, 7)}, because ${changes}.`;
}
