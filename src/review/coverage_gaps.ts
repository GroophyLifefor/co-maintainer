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

type FileRound = { origin: Origin; paths: string[] };
type Told = { origin: string; detail: string; single: string };
type Reason = { text: string; told: Told[] };

function fileGapsByRound(gaps: CoverageGap[]): FileRound[] {
  const files = new Map<string, FileRound>();
  for (const gap of gaps) {
    if (gap.kind !== "file") continue;
    const key = `${gap.round}:${gap.head}`;
    const entry = files.get(key) ?? { origin: gap, paths: [] };
    entry.paths.push(gap.path);
    files.set(key, entry);
  }
  return [...files.values()];
}

function fileRoundLine({ origin, paths }: FileRound): string {
  const shown = paths.slice(0, LISTED_PATHS).map(postedPathSpan).join(", ");
  const more =
    paths.length > LISTED_PATHS
      ? ` and ${paths.length - LISTED_PATHS} more`
      : "";
  const count =
    paths.length === 1 ? "1 file was" : `${paths.length} files were`;
  return `- ${where(origin)}: ${count} not reviewed: ${shown}${more}.`;
}

function laterFileRoundsLine(laterFiles: FileRound[]): string {
  const count = laterFiles.reduce((sum, { paths }) => sum + paths.length, 0);
  const rounds =
    laterFiles.length === 1
      ? "1 later round"
      : `${laterFiles.length} later rounds`;
  const files = count === 1 ? "1 more file was" : `${count} more files were`;
  return `- In ${rounds}, ${files} not reviewed.`;
}

/** What one gap adds to the reasons, under the key of its kind. A file gap
 * adds nothing: files are told by round. */
function toldGap(
  gap: CoverageGap,
): { key: string; text: string; told: Told } | undefined {
  const origin = where(gap);
  switch (gap.kind) {
    case "unreadable": {
      const count = gap.count === 1 ? "1 finding" : `${gap.count} findings`;
      return {
        key: "unreadable",
        text: "Findings could not be read",
        told: {
          origin,
          detail: `with ${count}`,
          single: `${count} could not be read`,
        },
      };
    }
    case "guide":
      return {
        key: "guide",
        text: "The review guide was rebuilt, and the files reviewed before were not read against the new guide",
        told: {
          origin,
          detail: "",
          single:
            "the review guide was rebuilt, and the files reviewed before were not read against the new guide",
        },
      };
    case "companion":
      return {
        key: "companion",
        text: "A companion pull request changed, and the files reviewed before were not read against it",
        told: {
          origin,
          detail: "",
          single:
            "a companion pull request changed, and the files reviewed before were not read against it",
        },
      };
    case "difference": {
      const since = gap.since.slice(0, 7);
      const because = differenceReasonText(gap.reason);
      return {
        key: `difference:${gap.reason}`,
        text: `The changes could not be read, because ${because}`,
        told: {
          origin,
          detail: `since ${since}`,
          single: `the changes since ${since} could not be read, because ${because}`,
        },
      };
    }
    case "file":
      return undefined;
  }
}

/** The reasons in the order they first appear, each naming all its rounds. */
function reasonsByKind(gaps: CoverageGap[]): Reason[] {
  const reasons = new Map<string, Reason>();
  for (const gap of gaps) {
    const added = toldGap(gap);
    if (!added) continue;
    const entry = reasons.get(added.key) ?? { text: added.text, told: [] };
    entry.told.push(added.told);
    reasons.set(added.key, entry);
  }
  return [...reasons.values()];
}

function reasonLine({ text, told }: Reason): string {
  if (told.length === 1) return `- ${told[0].origin}: ${told[0].single}.`;
  const shown = told
    .slice(0, LISTED_ROUNDS)
    .map(({ origin, detail }) => (detail ? `${origin} ${detail}` : origin))
    .join(", ");
  const later =
    told.length > LISTED_ROUNDS
      ? `, and ${told.length - LISTED_ROUNDS} later rounds`
      : "";
  return `- ${text}: ${shown}${later}.`;
}

/** One line for each reason, with the round it comes from. Files are told
 * together for each round. */
export function coverageGapLines(gaps: CoverageGap[]): string[] {
  // Files are told one line per round for the first rounds, and the rest are
  // counted on one line, so the block stays short however many pushes came.
  const fileRounds = fileGapsByRound(gaps);
  const lines = fileRounds.slice(0, LISTED_ROUNDS).map(fileRoundLine);
  const laterFiles = fileRounds.slice(LISTED_ROUNDS);
  if (laterFiles.length > 0) lines.push(laterFileRoundsLine(laterFiles));
  // The same reason from several rounds is one line that names its rounds,
  // so a long-lived pull request does not repeat a sentence for every push.
  lines.push(...reasonsByKind(gaps).map(reasonLine));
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
