/** Turns the model's answer of one review round into stored findings: what
 * the answer says about earlier findings, what it adds, and what it repeats. */
import {
  answerFindings,
  answerUnreadable,
  answerVerdicts,
  logParsed,
} from "../pr/answer.ts";
import type { ParsedFinding } from "../pr/findings.ts";
import { matchRepeat } from "../pr/rounds.ts";
import { rechecked } from "../review/review_carry.ts";
import {
  anchorTextFromPatch,
  type CarryItem,
  type CarryPrevious,
  classifyCarryItems,
  resolveCarryOutcomes,
  withoutWithdrawn,
} from "../review/carry_over.ts";
import type { runReviewEngine } from "../review/engine.ts";
import { ANSWER_FAILURE_CAUSE } from "../review/failed_answer.ts";
import { referencesJson } from "../review/references.ts";
import type { Revision } from "../review/revision.ts";
import {
  insertFinding,
  listCarryableFindingsForReview,
  listFindingsForPr,
  listWithdrawnFindingsForPr,
} from "../store/findings.ts";
import type { SubjectRevisionRow } from "../store/rows.ts";
import { redact } from "../util/redact.ts";
import type { LogFn } from "./jobs.ts";
import { severityOf } from "./review_text.ts";

type RoundResponse = Awaited<ReturnType<typeof runReviewEngine>>;

export function storeRoundFindings(input: {
  repo: string;
  prNumber: number;
  reviewId: string;
  response: RoundResponse;
  revision: Revision;
  /** What the last round left to judge, null on a first or fresh round. */
  carryPrevious: CarryPrevious | null;
  /** The last round, present whenever `carryPrevious` is. */
  subjectRevision: SubjectRevisionRow | undefined;
  /** A companion changed, so unchanged findings are checked again. */
  companionChanged: boolean;
  log: LogFn;
}) {
  const {
    repo,
    prNumber,
    reviewId,
    response,
    revision,
    subjectRevision,
    companionChanged,
    log,
  } = input;
  const { unreadable, carryPrevious } = stopOnUnreadableAnswer(
    response,
    input.carryPrevious,
    log,
  );
  const guideBuiltAt = response.guideBuiltAt;
  const visiblePaths = new Set(response.visiblePaths);
  const carryItems = readPreviousRound(
    carryPrevious,
    revision,
    visiblePaths,
    guideBuiltAt,
    companionChanged,
  );
  const parsed = dropWithdrawnRepeats(response, repo, prNumber, revision, log);
  const unreadableFindings = answerUnreadable(response);
  logParsed(log, parsed, unreadableFindings);
  const stored = carryPrevious
    ? storeAgainstPreviousRound({
        repo,
        reviewId,
        response,
        revision,
        previousReviewId: subjectRevision!.review_id,
        carryItems,
        visiblePaths,
        parsed,
      })
    : storeNewFindings(repo, prNumber, reviewId, response, revision, parsed);
  const companionCount = storeCompanionFindings(repo, reviewId, response);
  return roundResult(
    stored,
    companionCount,
    unreadable,
    unreadableFindings,
    guideBuiltAt,
    visiblePaths,
  );
}

/** A failed answer judges none of the earlier findings, so nothing is carried. */
function stopOnUnreadableAnswer(
  response: RoundResponse,
  carryPrevious: CarryPrevious | null,
  log: LogFn,
) {
  if (response.failure === undefined) {
    return { unreadable: false, carryPrevious };
  }
  log("warn", `review failed: ${ANSWER_FAILURE_CAUSE[response.failure]}`);
  return { unreadable: true, carryPrevious: null };
}

function readPreviousRound(
  carryPrevious: CarryPrevious | null,
  revision: Revision,
  visiblePaths: Set<string>,
  guideBuiltAt: string | null,
  companionChanged: boolean,
): CarryItem[] {
  if (!carryPrevious) return [];
  return rechecked(
    classifyCarryItems(carryPrevious, revision, visiblePaths, guideBuiltAt),
    companionChanged,
  );
}

/** The answer's findings without those that repeat a withdrawn one. */
function dropWithdrawnRepeats(
  response: RoundResponse,
  repo: string,
  prNumber: number,
  revision: Revision,
  log: LogFn,
): ParsedFinding[] {
  const { kept, dropped } = withoutWithdrawn(
    answerFindings(response),
    listWithdrawnFindingsForPr(repo, prNumber).map((row) => ({
      path: row.path,
      lineFrom: row.line_from,
      anchorText: row.anchor_text,
    })),
    revision,
  );
  if (dropped.length > 0) {
    log(
      "info",
      `dropped ${dropped.length} finding(s) the bot withdrew earlier, their lines are unchanged`,
    );
  }
  return kept;
}

/** Judges the last round's findings by the answer and stores the outcome
 * together with the new findings. */
function storeAgainstPreviousRound(input: {
  repo: string;
  reviewId: string;
  response: RoundResponse;
  revision: Revision;
  previousReviewId: string;
  carryItems: CarryItem[];
  visiblePaths: Set<string>;
  parsed: ParsedFinding[];
}) {
  const {
    repo,
    reviewId,
    response,
    revision,
    previousReviewId,
    carryItems,
    visiblePaths,
    parsed,
  } = input;
  let openCount = 0;
  let closedCount = 0;
  const postedById = new Map(
    listCarryableFindingsForReview(previousReviewId).map((row) => [
      row.id,
      row.posted_comment_id,
    ]),
  );
  const verdicts = answerVerdicts(response);
  const resolved = resolveCarryOutcomes(
    carryItems,
    revision,
    visiblePaths,
    verdicts,
    parsed,
  );
  for (const row of resolved) {
    if (row.state === "open") openCount++;
    if (row.state === "closed") closedCount++;
    const patch =
      revision.files.find((file) => file.path === row.path)?.patch ?? "";
    insertFinding({
      id: row.id,
      reviewId,
      severity: row.severity,
      path: row.path ?? undefined,
      lineFrom: row.lineFrom ?? undefined,
      lineTo: row.lineTo ?? undefined,
      title: row.title,
      bodyMd: redact(row.bodyMd),
      anchorText:
        row.anchorText ??
        (row.path && row.lineFrom
          ? anchorTextFromPatch(patch, row.lineFrom, row.lineTo ?? row.lineFrom)
          : null),
      state: row.state,
      referencesJson: referencesJson(row, repo, response.referenceContext),
      carriedFromFindingId: row.carriedFromId,
      closeReason: row.closeReason ?? undefined,
      firstSeenReviewId: row.firstSeenReviewId ?? undefined,
      threadCommentId:
        row.state === "open" && row.carriedFromId
          ? (postedById.get(row.carriedFromId) ?? undefined)
          : undefined,
    });
  }
  return { totalFindings: resolved.length, openCount, closedCount };
}

/** A first or fresh round: every finding is new, a repeat keeps its history. */
function storeNewFindings(
  repo: string,
  prNumber: number,
  reviewId: string,
  response: RoundResponse,
  revision: Revision,
  parsed: ParsedFinding[],
) {
  const previous = listFindingsForPr(repo, prNumber).filter(
    (row) => row.review_id !== reviewId,
  );
  for (const finding of parsed) {
    const repeat = matchRepeat(finding, previous);
    // The next round finds the line again by this text, as the carry-over
    // round above stores it for its own new findings.
    const patch =
      revision.files.find((file) => file.path === finding.path)?.patch ?? "";
    insertFinding({
      id: crypto.randomUUID(),
      reviewId,
      severity: finding.severity ?? severityOf(finding.heading),
      path: finding.path,
      lineFrom: finding.from || undefined,
      lineTo: finding.to || undefined,
      title: finding.heading || finding.path,
      bodyMd: redact(finding.excerpt),
      anchorText: anchorTextFromPatch(patch, finding.from, finding.to),
      state: "new",
      referencesJson: referencesJson(
        { referenceIds: finding.references ?? [] },
        repo,
        response.referenceContext,
      ),
      firstSeenReviewId: repeat
        ? (repeat.first_seen_review_id ?? repeat.review_id)
        : undefined,
      threadCommentId: repeat?.posted_comment_id ?? undefined,
    });
  }
  return { totalFindings: parsed.length, openCount: 0, closedCount: 0 };
}

/** A finding the model placed on a companion file has no location: the
 * summary lists it, labeled with the companion. Returns how many were stored. */
function storeCompanionFindings(
  repo: string,
  reviewId: string,
  response: RoundResponse,
): number {
  let count = 0;
  for (const row of response.companionFindings ?? []) {
    insertFinding({
      id: row.id,
      reviewId,
      severity: row.severity,
      title: row.title,
      bodyMd: redact(row.bodyMd),
      anchorText: null,
      state: "new",
      referencesJson: referencesJson(row, repo, response.referenceContext),
    });
    count++;
  }
  return count;
}

function roundResult(
  stored: { totalFindings: number; openCount: number; closedCount: number },
  companionCount: number,
  unreadable: boolean,
  unreadableFindings: number,
  guideBuiltAt: string | null,
  visiblePaths: Set<string>,
) {
  return {
    totalFindings: stored.totalFindings + companionCount,
    openCount: stored.openCount,
    closedCount: stored.closedCount,
    unreadable,
    unreadableFindings,
    guideBuiltAt,
    visiblePaths,
  };
}
