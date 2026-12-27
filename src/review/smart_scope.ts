/** When a round of the `smart` review scope reads the whole pull request, and
 * the sentence that says which it read and why. The certain cases are decided
 * here, the rest by a small model (`smart_judge.ts`). `docs/md/review.md`
 * ("Smart scope") writes both down. */
import type { CoverageGap, DifferenceReason } from "./coverage_gaps.ts";
import { differenceReasonText } from "./coverage_gaps.ts";

/** Why a round reads the whole pull request. */
export type WholeReason =
  | "first"
  | "blocked"
  | "guide"
  | "companion"
  | "unread"
  | "large"
  | "unjudged"
  | { judged: string }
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

function wholeText(reason: WholeReason): string {
  if (typeof reason === "object" && "judged" in reason) return reason.judged;
  if (typeof reason === "object") {
    return `the changes since ${reason.since.slice(0, 7)} could not be read, because ${differenceReasonText(reason.difference)}`;
  }
  switch (reason) {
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
    case "large":
      return "at least half of its changed lines are new since the last review";
    case "unjudged":
      return "the model that decides this gave no answer";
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
