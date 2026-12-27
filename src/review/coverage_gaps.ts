/** What no round of a pull request has covered yet. A repository with
 * incremental scope never widens a round to the whole pull request on its
 * own: a user who chose "only what changed" chose it on purpose. What the
 * rounds left out is kept on the pull request instead, and while anything is
 * there an incremental round reviews only what changed and does not approve.
 * A whole-pr round reads everything again, so what it leaves out is all that
 * stays. Files the exclude setting leaves out and binary files are never on
 * the record: nobody is asked to read them. */
import { postedPathSpan } from "./coverage.ts";

type Origin = { round: number; head: string };

export type CoverageGap =
  /** A file the model never received. */
  | ({ kind: "file"; path: string } & Origin)
  /** Findings in the model's answer that had no path or title. */
  | ({ kind: "unreadable"; count: number } & Origin)
  /** The review guide was rebuilt after the files before were read. */
  | ({ kind: "guide" } & Origin)
  /** A companion pull request changed after the files before were read. */
  | ({ kind: "companion" } & Origin)
  /** GitHub could not give the changes between two commits. */
  | ({ kind: "difference"; since: string; reason: DifferenceReason } & Origin);

/** Why the changes between two commits could not be read. */
export type DifferenceReason = "gone" | "refused" | "cap";

export function differenceReasonText(reason: DifferenceReason): string {
  switch (reason) {
    case "gone":
      return "GitHub no longer has the earlier commit";
    case "refused":
      return "GitHub refused access to the comparison";
    case "cap":
      return "GitHub lists at most 300 changed files between two commits";
  }
}

export function parseCoverageGaps(
  json: string | null | undefined,
): CoverageGap[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as CoverageGap[]) : [];
  } catch {
    return [];
  }
}

export type RoundCoverage = {
  scope: "whole-pr" | "incremental";
  round: number;
  head: string;
  /** Paths the model saw in this round. */
  read: Iterable<string>;
  /** Paths of the pull request a review is asked to read: excluded and
   * binary files are not among them. Absent when the round could not list
   * the pull request's files: earlier file gaps then stay as they are. */
  reviewable?: Iterable<string>;
  /** Paths this round's model never received. */
  unread: string[];
  unreadableFindings: number;
  guideRebuilt: boolean;
  companionChanged: boolean;
  difference?: { since: string; reason: DifferenceReason };
};

/** The record after a round. A whole-pr round starts from nothing. An
 * incremental round keeps what earlier rounds left out, less the files it
 * read now and the files no longer to be read, and adds its own. */
export function nextCoverageGaps(
  previous: CoverageGap[],
  round: RoundCoverage,
): CoverageGap[] {
  const origin = { round: round.round, head: round.head };
  const read = new Set(round.read);
  const reviewable = round.reviewable ? new Set(round.reviewable) : undefined;
  const incremental = round.scope === "incremental";
  const kept = incremental
    ? previous.filter(
        (gap) =>
          gap.kind !== "file" ||
          (!read.has(gap.path) && (!reviewable || reviewable.has(gap.path))),
      )
    : [];
  const onRecord = new Set(
    kept.flatMap((gap) => (gap.kind === "file" ? [gap.path] : [])),
  );
  const added: CoverageGap[] = [];
  for (const path of round.unread) {
    if (onRecord.has(path) || (reviewable && !reviewable.has(path))) continue;
    onRecord.add(path);
    added.push({ kind: "file", path, ...origin });
  }
  if (round.unreadableFindings > 0) {
    added.push({
      kind: "unreadable",
      count: round.unreadableFindings,
      ...origin,
    });
  }
  if (incremental && round.guideRebuilt) {
    added.push({ kind: "guide", ...origin });
  }
  if (incremental && round.companionChanged) {
    added.push({ kind: "companion", ...origin });
  }
  if (incremental && round.difference) {
    added.push({ kind: "difference", ...round.difference, ...origin });
  }
  return [...kept, ...added];
}

const LISTED_PATHS = 10;
const LISTED_ROUNDS = 10;

function where(gap: Origin): string {
  return `Round ${gap.round}${gap.head ? ` (${gap.head.slice(0, 7)})` : ""}`;
}

/** One line for each reason, with the round it comes from. Files are told
 * together for each round. */
export function coverageGapLines(gaps: CoverageGap[]): string[] {
  const lines: string[] = [];
  const files = new Map<string, { origin: Origin; paths: string[] }>();
  for (const gap of gaps) {
    if (gap.kind !== "file") continue;
    const key = `${gap.round}:${gap.head}`;
    const entry = files.get(key) ?? { origin: gap, paths: [] };
    entry.paths.push(gap.path);
    files.set(key, entry);
  }
  // Files are told one line per round for the first rounds, and the rest are
  // counted on one line, so the block stays short however many pushes came.
  const fileRounds = [...files.values()];
  for (const { origin, paths } of fileRounds.slice(0, LISTED_ROUNDS)) {
    const shown = paths.slice(0, LISTED_PATHS).map(postedPathSpan).join(", ");
    const more =
      paths.length > LISTED_PATHS
        ? ` and ${paths.length - LISTED_PATHS} more`
        : "";
    const count =
      paths.length === 1 ? "1 file was" : `${paths.length} files were`;
    lines.push(`- ${where(origin)}: ${count} not reviewed: ${shown}${more}.`);
  }
  const laterFiles = fileRounds.slice(LISTED_ROUNDS);
  if (laterFiles.length > 0) {
    const count = laterFiles.reduce((sum, { paths }) => sum + paths.length, 0);
    const rounds =
      laterFiles.length === 1
        ? "1 later round"
        : `${laterFiles.length} later rounds`;
    const files = count === 1 ? "1 more file was" : `${count} more files were`;
    lines.push(`- In ${rounds}, ${files} not reviewed.`);
  }
  // The same reason from several rounds is one line that names its rounds,
  // so a long-lived pull request does not repeat a sentence for every push.
  type Told = { origin: string; detail: string; single: string };
  const reasons = new Map<string, { text: string; told: Told[] }>();
  const add = (key: string, text: string, told: Told): void => {
    const entry = reasons.get(key) ?? { text, told: [] };
    entry.told.push(told);
    reasons.set(key, entry);
  };
  for (const gap of gaps) {
    const origin = where(gap);
    switch (gap.kind) {
      case "unreadable": {
        const count = gap.count === 1 ? "1 finding" : `${gap.count} findings`;
        add("unreadable", "Findings could not be read", {
          origin,
          detail: `with ${count}`,
          single: `${count} could not be read`,
        });
        break;
      }
      case "guide":
        add(
          "guide",
          "The review guide was rebuilt, and the files reviewed before were not read against the new guide",
          {
            origin,
            detail: "",
            single:
              "the review guide was rebuilt, and the files reviewed before were not read against the new guide",
          },
        );
        break;
      case "companion":
        add(
          "companion",
          "A companion pull request changed, and the files reviewed before were not read against it",
          {
            origin,
            detail: "",
            single:
              "a companion pull request changed, and the files reviewed before were not read against it",
          },
        );
        break;
      case "difference": {
        const since = gap.since.slice(0, 7);
        const because = differenceReasonText(gap.reason);
        add(
          `difference:${gap.reason}`,
          `The changes could not be read, because ${because}`,
          {
            origin,
            detail: `since ${since}`,
            single: `the changes since ${since} could not be read, because ${because}`,
          },
        );
        break;
      }
      case "file":
        break;
    }
  }
  for (const { text, told } of reasons.values()) {
    if (told.length === 1) {
      lines.push(`- ${told[0].origin}: ${told[0].single}.`);
      continue;
    }
    const shown = told
      .slice(0, LISTED_ROUNDS)
      .map(({ origin, detail }) => (detail ? `${origin} ${detail}` : origin))
      .join(", ");
    const later =
      told.length > LISTED_ROUNDS
        ? `, and ${told.length - LISTED_ROUNDS} later rounds`
        : "";
    lines.push(`- ${text}: ${shown}${later}.`);
  }
  return lines;
}

/** The block a review shows under its findings: why it does not approve,
 * with one line for each reason. Empty when nothing is on the record. */
export function coverageGapBlock(
  gaps: CoverageGap[],
  withholds: boolean,
): string {
  const lines = coverageGapLines(gaps);
  if (lines.length === 0) return "";
  const head = withholds
    ? "This pull request is not approved until a review of the whole pull request reads what these rounds left out:"
    : "These rounds left parts of the pull request unread:";
  return `\n\n${head}\n\n${lines.join("\n")}`;
}

/** What the record holds beyond this round's own unread files and
 * unreadable findings, which the review's other lists already tell. */
export function earlierCoverageGaps(
  gaps: CoverageGap[],
  round: number,
): CoverageGap[] {
  return gaps.filter(
    (gap) =>
      gap.round !== round || (gap.kind !== "file" && gap.kind !== "unreadable"),
  );
}

/** The check run's sentence for a round that withholds its approval. */
export function coverageGapSummary(gaps: CoverageGap[]): string {
  const rounds = new Set(gaps.map((gap) => gap.round)).size;
  return rounds === 1
    ? "Not approved: a round left part of this pull request unread, see the review."
    : `Not approved: ${rounds} rounds left parts of this pull request unread, see the review.`;
}
