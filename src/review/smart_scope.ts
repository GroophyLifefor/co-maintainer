/** The rule of the `smart` review scope: whether a round reads the whole
 * pull request again or only what changed, and the sentence that says which.
 * `docs/md/review.md` ("Smart scope") writes the rule down with the
 * measurement it comes from: a whole read mostly finds what earlier rounds
 * overlooked, and it found a blocking finding they had missed four times as
 * often when the last review had asked for changes. */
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
  }
}

/** The line a review of a `smart` repository shows. `reason` is absent when
 * the round read only what changed since `sinceCommit`. */
export function smartScopeNote(
  reason: WholeReason | undefined,
  sinceCommit: string | undefined,
): string {
  return reason
    ? `Smart scope: this round read the whole pull request, because ${wholeText(reason)}.`
    : `Smart scope: this round read only what changed since ${(sinceCommit ?? "").slice(0, 7)}, because no blocking finding was open and less than half of the changed lines are new.`;
}
