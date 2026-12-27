/** Turns the model's answer of one review round into stored findings: what
 * the answer says about earlier findings, what it adds, and what it repeats. */
import {
  answerFindings,
  answerUnreadable,
  answerVerdicts,
  logParsed,
} from "../pr/answer.ts";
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

export function storeRoundFindings(input: {
  repo: string;
  prNumber: number;
  reviewId: string;
  response: Awaited<ReturnType<typeof runReviewEngine>>;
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
  let { carryPrevious } = input;
  const unreadable = response.failure !== undefined;
  if (unreadable) {
    log("warn", `review failed: ${ANSWER_FAILURE_CAUSE[response.failure!]}`);
    // A failed answer judges none of the earlier findings.
    carryPrevious = null;
  }
  const guideBuiltAt = response.guideBuiltAt;
  const visiblePaths = new Set(response.visiblePaths);
  let carryItems: CarryItem[] = [];
  if (carryPrevious) {
    carryItems = rechecked(
      classifyCarryItems(carryPrevious, revision, visiblePaths, guideBuiltAt),
      companionChanged,
    );
  }
  const { kept: parsed, dropped: repeatsOfWithdrawn } = withoutWithdrawn(
    answerFindings(response),
    listWithdrawnFindingsForPr(repo, prNumber).map((row) => ({
      path: row.path,
      lineFrom: row.line_from,
      anchorText: row.anchor_text,
    })),
    revision,
  );
  if (repeatsOfWithdrawn.length > 0) {
    log(
      "info",
      `dropped ${repeatsOfWithdrawn.length} finding(s) the bot withdrew earlier, their lines are unchanged`,
    );
  }
  const unreadableFindings = answerUnreadable(response);
  logParsed(log, parsed, unreadableFindings);
  let totalFindings = parsed.length;
  let openCount = 0;
  let closedCount = 0;
  if (carryPrevious) {
    const postedById = new Map(
      listCarryableFindingsForReview(subjectRevision!.review_id).map((row) => [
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
    totalFindings = resolved.length;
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
            ? anchorTextFromPatch(
                patch,
                row.lineFrom,
                row.lineTo ?? row.lineFrom,
              )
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
  } else {
    const previous = listFindingsForPr(repo, prNumber).filter(
      (row) => row.review_id !== reviewId,
    );
    for (const finding of parsed) {
      const repeat = matchRepeat(finding, previous);
      // The next round finds the line again by this text, as the carry-over
      // branch above stores it for its own new findings.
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
  }
  // A finding the model placed on a companion file has no location: the
  // summary lists it, labeled with the companion.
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
    totalFindings++;
  }
  return {
    totalFindings,
    openCount,
    closedCount,
    unreadable,
    unreadableFindings,
    guideBuiltAt,
    visiblePaths,
  };
}
