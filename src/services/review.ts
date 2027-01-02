/** Review jobs: run the model, persist findings, post to GitHub. */
import { UNREADABLE_NOTE, unreadableNote } from "../pr/findings_json.ts";
import { extensionsBlock } from "../extensions/report.ts";
import { loadExtensionReport } from "../store/extensions.ts";
import { setGitHubAuth } from "../pr/git_auth.ts";
import { createAiProvider } from "../ai/provider.ts";
import { withRetrySignal } from "../ai/retry.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import { clientFor, resolveInstallationId } from "./app_access.ts";
import {
  GitHubHttpError,
  isAccessDenied,
  isRateLimited,
} from "../github/client.ts";
import { type ParsedFinding } from "../pr/findings.ts";
import { type Anchor } from "../pr/hunks.ts";
import { stripSuggestion } from "../pr/suggestion.ts";
import {
  COMPARE_FILE_CAP,
  githubPullRequestToRevision,
} from "../pr/github_revision.ts";
import { restorePatches } from "../local/serverless.ts";
import { IMPORT_TRIGGER } from "./import_state.ts";
import { visiblePathsToSave } from "../review/visible_paths.ts";
import {
  buildCarryPromptSection,
  type CarryPrevious,
  classifyCarryItems,
  guideRebuiltSince,
  incrementalDiffPaths,
} from "../review/carry_over.ts";
import { runReviewEngine } from "../review/engine.ts";
import { UNREADABLE_ANSWER_SUMMARY } from "../review/failed_answer.ts";
import { breakMentions } from "../util/mentions.ts";
import {
  addResponseCost,
  costColumns,
  emptyTally,
  settle,
  type CostTally,
} from "../util/cost.ts";
import { loadGuides } from "../review/guides.ts";
import { serverDiagramOptions } from "../review/diagram.ts";
import {
  reviewBlockingFrom,
  isBlocking,
  DEFAULT_REVIEW_BLOCKING,
  type ReviewBlocking,
} from "../review/blocking.ts";
import {
  isOwnReviewBody,
  isReviewOfJob,
  metadataLinesFrom,
  withReviewMarker,
} from "../review/metadata.ts";
import type { Snapshot } from "../pr/snapshot.ts";
import {
  readConfig,
  resolveRepoSettings,
  resolvedAiToken,
  reviewAiProvider,
  isForkPull,
  reviewEventMode,
  reviewPostsAsComment,
} from "../config.ts";
import { redact } from "../util/redact.ts";
import { getRepo } from "../store/repos.ts";
import { dashboardPrUrl } from "./dashboard_link.ts";
import { rememberPullTitle } from "../store/pull_titles.ts";
import {
  findNoteCommentId,
  getReview,
  getReviewByJobId,
  insertReview,
  latestFindingsReview,
  latestPostedReview,
  setReviewHead,
  setReviewScope,
  setReviewStatus,
} from "../store/reviews.ts";
import {
  listAppFindingsForPr,
  listCarryableFindingsForReview,
  listFindingsForReview,
  setFindingPosted,
} from "../store/findings.ts";
import {
  getOrCreatePrSubject,
  getSubjectRevision,
  parseRevisionFiles,
  parseVisiblePaths,
  saveSubjectRevision,
  getCoverageGaps,
  prCoverageGaps,
  setCoverageGaps,
} from "../store/subjects.ts";
import {
  cancel as cancelJob,
  enqueue,
  type LogFn,
  registerHandler,
} from "./jobs.ts";
import {
  alreadyNoted,
  claimNote,
  QUEUED_TOO_LONG,
  QUEUED_TOO_LONG_NO_NOTE,
  QUEUED_TOO_LONG_NOTE,
  releaseNote,
  waitedTooLong,
} from "./queue_age.ts";
import {
  REVIEWED_NOTE,
  SKIP_HINT,
  humanCopy,
  hasForbiddenCopy,
  failedNoteBody,
  splitInline,
  commentsWithoutDiff,
  bodyWithMovedComments,
  reviewBody,
  referencesText,
  inlineCommentBody,
  rowFinding,
  sameBody,
  repeatsComment,
  type ReviewMetadata,
} from "./review_text.ts";
import { coverageMissing } from "../review/coverage.ts";
import {
  coverageGapBlock,
  coverageGapSummary,
  differenceReasonText,
  earlierCoverageGaps,
  nextCoverageGaps,
  type CoverageGap,
  type DifferenceReason,
} from "../review/coverage_gaps.ts";
import { applyExclude, excludeGlobsFor } from "../pr/exclude.ts";
import { requestedReviewBlocked } from "./review_gate.ts";
import {
  LARGE_PULL_FILES,
  mostlyNew,
  onlyText,
  pullChanges,
  smartScopeNote,
  wholeReasonBefore,
  type WholeReason,
} from "../review/smart_scope.ts";
export { clientFor, resolveInstallationId };
import type { AiProvider, GitHubClient, Json, Options } from "../types.ts";
import type { FindingRow, JobRow, ReviewRow } from "../store/rows.ts";
import { getEnv } from "../util/runtime.ts";
import { hasWriteAccess } from "../github/write_access.ts";
import { getPull, type GitHubPull } from "../github/pull.ts";
import { withExtensions } from "../extensions/session.ts";
import { appPrContext } from "../extensions/contexts.ts";
import { reviewResultJson } from "../extensions/review_result.ts";
import { EMPTY_REPORT, type ExtensionReport } from "../extensions/report.ts";
import {
  reviewBodyWithExtensions,
  reviewEventWithExtensions,
  splitExtensionFindings,
  standingExtensionFindings,
} from "../extensions/render_review.ts";
import { parseStoredReferences } from "../review/references.ts";
import { addExtensionCost } from "../extensions/cost.ts";
import {
  appReviewCompanions,
  companionsChangedSince,
} from "./review_companions.ts";
import { storeRoundFindings } from "./review_findings.ts";
import { rechecked } from "../review/review_carry.ts";
import type { ReviewCompanions } from "../pr/companion_tools.ts";

const ACCESS_DENIED_BODY =
  "The App does not have access to review this pull request.";

function post(
  client: GitHubClient,
  endpoint: string,
  body: unknown,
): Promise<Json> {
  if (!client.write) {
    throw new Error("this GitHub client cannot post");
  }
  return client.write<Json>(endpoint, body);
}

/** The dashboard's public origin, when one is configured, so a failure note
 * links to a page a reader can open. No saved address means a root-relative
 * link, which still resolves for anyone on the dashboard. */
function dashboardOrigin(): string {
  const url = readConfig().webhookUrl;
  if (!url) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** The note already left for this push, if any, so a second failure or a retry
 * edits that one instead of opening a duplicate. */
function existingNoteId(job: JobRow): string | undefined {
  const review = getReviewByJobId(job.id);
  return (
    review?.note_comment_id ??
    findNoteCommentId(job.repo, job.pr_number ?? 0, review?.head_sha ?? null)
  );
}

/** A failed attempt ends in `failed` with its cost, and leaves exactly one
 * note linking the dashboard job. Posting that note is best effort: a GitHub
 * refusal there must not hide the AI failure itself. */
async function recordFailedReview(
  github: GitHubClient,
  job: JobRow,
  reviewId: string,
  costTally: CostTally,
  log: LogFn,
): Promise<void> {
  setReviewStatus(reviewId, "failed", {
    ...costColumns(settle(costTally)),
  });
  if (job.pr_number === null || existingNoteId(job)) return;
  try {
    const posted = await post(
      github,
      `repos/${job.repo}/issues/${job.pr_number}/comments`,
      { body: failedNoteBody(job, dashboardOrigin()) },
    );
    setReviewStatus(reviewId, "failed", {
      note_comment_id: String(posted.id ?? ""),
    });
  } catch (error) {
    log("warn", `could not post the failure note: ${redact(String(error))}`);
  }
}

/** A retry that posted a review rewrites the earlier failure note to say so.
 * The note is not deleted, and no second note is opened. */
async function resolveFailureNote(
  github: GitHubClient,
  job: JobRow,
  reviewId: string,
  log: LogFn,
): Promise<void> {
  const noteId = existingNoteId(job);
  if (!noteId) return;
  // An edit is a PATCH, the method the App's permission table names. GitHub
  // has no POST for it, so a client without PATCH cannot edit the note.
  if (!github.patch) {
    log("info", "could not update the failure note: this client cannot edit");
    return;
  }
  try {
    await github.patch<Json>(`repos/${job.repo}/issues/comments/${noteId}`, {
      body: REVIEWED_NOTE,
    });
    setReviewStatus(reviewId, "posted", { note_comment_id: noteId });
  } catch (error) {
    log("warn", `could not update the failure note: ${redact(String(error))}`);
  }
}

/** The GitHub review event for a set of stored findings (#137).
 *
 * Only open findings count, and the event follows the same blocking rule as
 * the exit code (`isBlocking`): `model` reads the model's own label, P0 always
 * blocking, `severity` blocks on P0 and P1. A review with no open blocking
 * finding approves, and its non-blocking findings stay as comments. An
 * approval also clears an earlier "changes requested" from this bot, which a
 * comment-only review never did. */
export function appReviewEvent(
  findings: { severity: string; title: string; state?: string }[],
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): "REQUEST_CHANGES" | "COMMENT" | "APPROVE" {
  const blocking = findings.some(
    (row) =>
      row.state !== "closed" &&
      isBlocking(mode, { severity: row.severity, text: row.title }),
  );
  return blocking ? "REQUEST_CHANGES" : "APPROVE";
}

/** The open findings of the pull request that block, whichever round stored
 * them. A finding carried from round to round counts once, by its newest copy,
 * and stays blocking when any copy was stored as blocking: a later answer that
 * rewrites its text does not close it. */
function openBlockingFindings(
  repo: string,
  prNumber: number,
  mode: ReviewBlocking,
): FindingRow[] {
  const rows = listAppFindingsForPr(repo, prNumber);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const carried = new Set(rows.map((row) => row.carried_from_finding_id));
  const blocks = (row: FindingRow): boolean => {
    for (
      let copy: FindingRow | undefined = row;
      copy;
      copy = byId.get(copy.carried_from_finding_id ?? "")
    ) {
      if (isBlocking(mode, { severity: row.severity, text: copy.title })) {
        return true;
      }
    }
    return false;
  };
  return rows.filter(
    (row) => row.state !== "closed" && !carried.has(row.id) && blocks(row),
  );
}

const OPEN_BLOCKING_NOTE = "Not approved, blocking findings are still open:";

/** The line of a review body that names what held its approval back. */
function openBlockingNote(held: FindingRow[]): string {
  const named = held.map((row) => {
    const path = row.path ? `\`${row.path}\`` : "no file";
    return `${path} ${breakMentions(humanCopy(row.title))}`;
  });
  return `${OPEN_BLOCKING_NOTE} ${named.join(", ")}`;
}

function missingFiles(metadata: ReviewMetadata): number {
  return metadata.coverage ? coverageMissing(metadata.coverage) : 0;
}

/** How the check run of a finished review ends. A review with files the model
 * never received, or with a finding nobody could read (`unread` is the
 * sentence that says so), is not a success, whatever else it found. Nor is a
 * round while something earlier rounds left out is on the pull request's
 * record (`held` is the sentence that says so). */
function checkOutcome(
  openFindings: number,
  missing: number,
  unread?: string,
  held?: string,
): {
  conclusion: "success" | "neutral";
  title: string;
  summary?: string;
} {
  if (missing > 0 || held) {
    const files = missing === 1 ? "1 file was" : `${missing} files were`;
    const found =
      openFindings === 0 && !unread
        ? "No actionable findings in the files reviewed."
        : `${openFindings} finding(s) reported.`;
    return {
      conclusion: "neutral",
      title: "Review incomplete",
      summary: [
        missing > 0 ? `${files} not reviewed.` : "",
        found,
        unread,
        held,
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  if (unread) {
    return {
      conclusion: "neutral",
      title: openFindings === 0 ? "Review completed" : "Review findings",
      summary: `${openFindings} finding(s) reported. ${unread}`,
    };
  }
  return openFindings === 0
    ? { conclusion: "success", title: "Review completed" }
    : { conclusion: "neutral", title: "Review findings" };
}

/** Why an approval was posted as a comment. The body says it, and a restart
 * reads it back from the posted review to end the check run neutral. */
const MOVED_HEAD_NOTE =
  "A newer commit arrived while this one was being reviewed, so this review does not approve. The newer commit will be reviewed.";
const UNREAD_HEAD_NOTE =
  "The pull request could not be read again to check for a newer commit, so this review does not approve.";

/** Why the reviewed commit must not be approved, read just before the review
 * is posted: an approval posted for an old commit still counts unless the
 * repository dismisses stale ones. Nothing when it is still the head. */
async function headNote(
  client: GitHubClient,
  job: JobRow,
  headSha: string,
  log: LogFn,
): Promise<string | undefined> {
  try {
    const pull = await getPull(client, job.repo, job.pr_number!);
    return pull.head?.sha === headSha ? undefined : MOVED_HEAD_NOTE;
  } catch (error) {
    log("warn", `could not read the head again: ${redact(String(error))}`);
    return UNREAD_HEAD_NOTE;
  }
}

/** Whether this repository shows references in review comments. Off unless
 * `set --repo <repo> --review-references=on` turned it on. */
function showsReferences(repo: string): boolean {
  return readConfig().repos?.[repo]?.reviewReferences === true;
}

/** The pull request's review comments by id. An unreadable list comes back
 * empty, so a repeat is posted again rather than going unsaid. */
async function postedCommentBodies(
  client: GitHubClient,
  job: JobRow,
  log: LogFn,
): Promise<Map<string, string>> {
  try {
    const listed = await client.pages<Json>(
      `repos/${job.repo}/pulls/${job.pr_number}/comments`,
    );
    return new Map(
      listed.map((item) => [String(item.id ?? ""), String(item.body ?? "")]),
    );
  } catch (error) {
    log(
      "warn",
      `could not read the earlier comments: ${redact(String(error))}`,
    );
    return new Map();
  }
}

/** What people with write access replied on each finding's inline thread,
 * oldest first, keyed by finding id. The next round weighs them when it
 * decides whether the finding still holds. */
async function findingReplies(
  client: GitHubClient,
  job: JobRow,
  rows: FindingRow[],
  log: LogFn,
): Promise<Map<string, string[]>> {
  const byThread = new Map<string, string>();
  for (const row of rows) {
    for (const id of [row.posted_comment_id, row.thread_comment_id]) {
      if (id) byThread.set(id, row.id);
    }
  }
  const replies = new Map<string, string[]>();
  if (byThread.size === 0) return replies;
  let listed: Json[];
  try {
    listed = await client.pages<Json>(
      `repos/${job.repo}/pulls/${job.pr_number}/comments`,
    );
  } catch (error) {
    log("warn", `could not read the review threads: ${redact(String(error))}`);
    return replies;
  }
  const access = new Map<string, Promise<boolean>>();
  const sorted = [...listed].sort((a, b) =>
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")),
  );
  for (const comment of sorted) {
    const findingId = byThread.get(String(comment.in_reply_to_id ?? ""));
    const user = comment.user as Json | undefined;
    const login = String(user?.login ?? "");
    if (!findingId || !login) continue;
    if (user?.type === "Bot" || login.endsWith("[bot]")) continue;
    if (!access.has(login)) {
      access.set(login, hasWriteAccess(client, job.repo, login));
    }
    if (!(await access.get(login))) continue;
    const list = replies.get(findingId) ?? [];
    list.push(String(comment.body ?? ""));
    replies.set(findingId, list);
  }
  return replies;
}

/** A review job's options: the config, with the job's pinned model (a
 * "Retry with the same model") over the configured one. The failed review
 * shows one model, so the pin covers both the review and the per-file
 * summaries. Pinning only the review model left the summaries on whatever
 * the setting said by then, a mix nobody chose. */
export function reviewOptionsForJob(
  repo: string,
  prNumber: number,
  args: { model?: string },
  warn?: (message: string) => void,
): Options {
  const options = reviewOptions(repo, prNumber, warn);
  return args.model
    ? { ...options, highModel: args.model, lowModel: args.model }
    : options;
}

export function reviewOptions(
  repo: string,
  prNumber: number,
  warn?: (message: string) => void,
): Options {
  const config = readConfig();
  const settings = resolveRepoSettings(config, repo);
  // With no provider saved the App review stays on OpenRouter, the same
  // fallback the CLI review uses.
  const ai = reviewAiProvider(settings.ai.value) as Options["ai"];
  return {
    command: "review",
    repo,
    prNumber,
    debug: false,
    logTime: false,
    improveMatrix: 1,
    ghConcurrent: 1,
    aiConcurrent: 1,
    auth: "gh",
    ai,
    aiToken: resolvedAiToken(config, ai),
    highModel: settings.highModel.value,
    lowModel: settings.lowModel.value,
    synthesisVersion: 17,
    includeCodebase: true,
    includePullRequests: true,
    includePullRequestChanges: true,
    includeCommitHistory: true,
    includeHowRepoWorks: true,
    onlyRequestChangedPr: false,
    useCodegraph: getRepo(repo)?.use_codegraph === 1,
    reviewBlocking: reviewBlockingFrom(settings.reviewBlocking.value),
    reviewSystemPrompt: config.repos?.[repo]?.reviewSystemPrompt,
    ...serverDiagramOptions(config.repos?.[repo] ?? {}, repo, warn),
  };
}

export function aiFor(options: Options): AiProvider {
  if (getEnv("CM_FAKE_AI") === "1") return new FakeAiProvider();
  const provider = createAiProvider(options, options.highModel ?? "");
  if (!provider) {
    throw new Error(
      "review needs an AI provider. run: co-maintainer set --ai=openrouter --token=...",
    );
  }
  return provider;
}

async function denyAccess(
  client: GitHubClient,
  job: JobRow,
  reviewId: string,
  log: LogFn,
  checkRunId?: string,
): Promise<void> {
  log("info", "pull request files were denied, posting one issue comment");
  setReviewStatus(reviewId, "posting");
  const posted = await post(
    client,
    `repos/${job.repo}/issues/${job.pr_number}/comments`,
    {
      body: ACCESS_DENIED_BODY,
    },
  );
  setReviewStatus(reviewId, "access_denied", {
    posted_review_id: String(posted.id ?? ""),
    posted_fallback: 1,
  });
  await finishCheck(
    client,
    job,
    checkRunId,
    "failure",
    "Review could not access the pull request files.",
    [],
    log,
  );
}

function checkAnnotations(
  findings: ReturnType<typeof listFindingsForReview>,
): Json[] {
  return findings
    .filter((finding) => finding.path)
    .slice(0, 50)
    .map((finding) => {
      const startLine = Math.max(1, finding.line_from ?? finding.line_to ?? 1);
      const endLine = Math.max(startLine, finding.line_to ?? startLine);
      return {
        path: finding.path,
        start_line: startLine,
        end_line: endLine,
        start_column: 1,
        end_column: 1,
        annotation_level:
          finding.severity === "P1"
            ? "failure"
            : finding.severity === "P2"
              ? "warning"
              : "notice",
        message: breakMentions(humanCopy(stripSuggestion(finding.body_md))),
        title: breakMentions(humanCopy(finding.title)),
      };
    });
}

async function startCheck(
  client: GitHubClient,
  job: JobRow,
  reviewId: string,
  headSha: string,
  log: LogFn,
): Promise<string | undefined> {
  if (!client.createCheckRun) return undefined;
  try {
    const check = await client.createCheckRun<Json>(
      `repos/${job.repo}/check-runs`,
      {
        name: "co-maintainer review",
        head_sha: headSha,
        // The job has been claimed, so the check starts as in progress and
        // needs no second call to say so.
        status: "in_progress",
        started_at: new Date().toISOString(),
        external_id: reviewId,
      },
    );
    const id = String(check.id ?? "");
    if (!id) {
      log("info", "GitHub Check Run did not return an id");
      return undefined;
    }
    setReviewStatus(reviewId, "drafting", { check_run_id: id });
    return id;
  } catch (error) {
    log("warn", `GitHub Check Run unavailable: ${redact(String(error))}`);
    return undefined;
  }
}

async function updateCheck(
  client: GitHubClient,
  job: JobRow,
  checkRunId: string | undefined,
  body: Json,
  log: LogFn,
): Promise<void> {
  if (!checkRunId || !client.updateCheckRun) return;
  try {
    await client.updateCheckRun<Json>(
      `repos/${job.repo}/check-runs/${checkRunId}`,
      body,
    );
  } catch (error) {
    log("warn", `GitHub Check Run update failed: ${redact(String(error))}`);
  }
}

/** A review stopped from the dashboard: nothing is posted, and its check run
 * closes as cancelled so the pull request does not wait on it forever. */
async function stoppedReview(
  client: GitHubClient,
  job: JobRow,
  reviewId: string,
  checkRunId: string | undefined,
  log: LogFn,
  costTally?: CostTally,
): Promise<void> {
  // A stopped review still spent what its finished AI calls cost.
  setReviewStatus(reviewId, "canceled", {
    ...(costTally ? costColumns(settle(costTally)) : {}),
  });
  await updateCheck(
    client,
    job,
    checkRunId,
    {
      status: "completed",
      conclusion: "cancelled",
      completed_at: new Date().toISOString(),
      output: {
        title: "Review stopped from the dashboard.",
        summary: "This commit was not reviewed. Nothing was posted.",
      },
    },
    log,
  );
  log("info", "stopped, nothing was posted");
}

async function finishCheck(
  client: GitHubClient,
  job: JobRow,
  checkRunId: string | undefined,
  conclusion: "success" | "neutral" | "failure",
  title: string,
  findings: ReturnType<typeof listFindingsForReview>,
  log: LogFn,
  /** Replaces the findings count, for a check that reviewed nothing. */
  summary?: string,
): Promise<void> {
  // A closed finding was fixed. Counting it would report work that is done.
  const open = findings.filter((finding) => finding.state !== "closed");
  await updateCheck(
    client,
    job,
    checkRunId,
    {
      status: "completed",
      conclusion,
      completed_at: new Date().toISOString(),
      output: {
        title: humanCopy(title),
        summary: humanCopy(
          summary ??
            (open.length === 0
              ? "No actionable findings."
              : `${open.length} finding(s) reported.`),
        ),
        annotations: checkAnnotations(open),
      },
    },
    log,
  );
}

/** Splits a round's stored findings into the threaded rows, the repeats,
 * which stay on their thread, and the fresh ones, which go inline. */
async function sortStoredFindings(
  client: GitHubClient,
  job: JobRow,
  reviewId: string,
  log: LogFn,
): Promise<{
  stored: FindingRow[];
  repeats: FindingRow[];
  freshRows: FindingRow[];
}> {
  const stored = listFindingsForReview(reviewId);
  // GitHub wraps every `in_reply_to` comment in a review of its own, so a round
  // posts no replies. A repeat stays on its thread and in the summary, and a
  // finding whose text changed goes inline on the one review.
  const threaded = stored.filter((row) => row.thread_comment_id);
  const earlier =
    threaded.length > 0
      ? await postedCommentBodies(client, job, log)
      : new Map<string, string>();
  const repeats = threaded.filter((row) => {
    const posted = earlier.get(row.thread_comment_id ?? "");
    return posted !== undefined && repeatsComment(row, posted);
  });
  const freshRows = stored.filter(
    (row) =>
      !repeats.includes(row) && (row.state === "new" || row.thread_comment_id),
  );
  return { stored, repeats, freshRows };
}

/** The stored row a finding was read from. */
function rowOf(
  rows: FindingRow[],
  finding: ParsedFinding,
): FindingRow | undefined {
  return rows.find(
    (item) =>
      item.path === finding.path &&
      item.line_from === finding.from &&
      item.line_to === finding.to,
  );
}

/** The references block of a finding's comment, empty when not shown. */
function referencesOf(
  rows: FindingRow[],
  showReferences: boolean,
  finding: ParsedFinding,
): string {
  const row = showReferences ? rowOf(rows, finding) : undefined;
  return row ? referencesText(row) : "";
}

type InlineComment = { anchor: Anchor; body: string };

type ReviewComment = {
  path: string;
  body: string;
  line: number;
  side: string;
  start_line?: number;
  start_side?: string;
};

/** The fresh findings the diff can hold, as review comments, and by row id so
 * their comment ids can be found after the post. */
function inlineComments(
  repo: string,
  freshRows: FindingRow[],
  files: Json[],
): { comments: ReviewComment[]; byRow: Map<string, InlineComment> } {
  const { inline } = splitInline(freshRows.map(rowFinding), files);
  const showReferences = showsReferences(repo);
  const byRow = new Map<string, InlineComment>();
  const comments: ReviewComment[] = [];
  for (const { finding, anchor, suggestion } of inline) {
    const text = inlineCommentBody(
      finding,
      suggestion,
      referencesOf(freshRows, showReferences, finding),
    );
    const row = rowOf(freshRows, finding);
    if (row) byRow.set(row.id, { anchor, body: text });
    comments.push({
      path: finding.path,
      body: text,
      line: anchor.line,
      side: "RIGHT",
      ...(anchor.start_line === undefined
        ? {}
        : { start_line: anchor.start_line, start_side: "RIGHT" }),
    });
  }
  return { comments, byRow };
}

/** What the review body lists besides this round's metadata. */
function reviewLists(
  stored: FindingRow[],
  files: Json[],
  extensions: ExtensionReport,
  record: { gaps: CoverageGap[]; round: number },
) {
  // The summary lists every open finding once, by what this round made of
  // it: found now, or found by an earlier round and still there.
  const summaryFindings = stored
    .filter((row) => row.state === "new")
    .map(rowFinding);
  const stillOpen = stored
    .filter((row) => row.state === "open")
    .map((row) => ({
      finding: rowFinding(row),
      since: row.first_seen_review_id
        ? (getReview(row.first_seen_review_id)?.head_sha ?? undefined)
        : undefined,
    }));
  const extensionSplit = splitExtensionFindings(extensions, files, humanCopy);
  // This round's own files and unreadable findings are told by the lists
  // above, so the record's block names the rest.
  const earlierGaps = earlierCoverageGaps(record.gaps, record.round);
  return { summaryFindings, stillOpen, extensionSplit, earlierGaps };
}

/** A repository in comment mode never approves or blocks, whatever the
 * findings or the extensions say: people decide the merge. A pull request
 * from a fork is posted the same way unless the repository chose
 * `auto-forks`. */
function postsAsComment(
  repo: string,
  metadata: ReviewMetadata,
  fork: boolean,
): boolean {
  return (
    Boolean(metadata.unreadable) ||
    reviewPostsAsComment(readConfig(), repo, fork)
  );
}

/** The review body, ending in the marker that names the job. */
function markedReviewBody(input: {
  job: JobRow;
  files: Json[];
  metadata: ReviewMetadata;
  extensions: ExtensionReport;
  record: { gaps: CoverageGap[]; round: number };
  lists: ReturnType<typeof reviewLists>;
  asComment: boolean;
  missing: number;
}): string {
  const { job, files, metadata, extensions, record } = input;
  const { lists, asComment, missing } = input;
  const shown = metadataLinesFrom(
    resolveRepoSettings(readConfig(), job.repo).reviewMetadata.value,
  );
  return withReviewMarker(
    reviewBodyWithExtensions(
      reviewBody(
        lists.summaryFindings,
        {
          ...metadata,
          shown,
          withholdsApproval: !asComment && missing > 0,
          gaps: coverageGapBlock(lists.earlierGaps, !asComment),
          pageLink: coveragePageLink(
            job.repo,
            job.pr_number,
            !asComment && record.gaps.length > 0,
          ),
          lineCounts: new Map(
            files.map((file) => [
              String(file.filename ?? ""),
              {
                additions: Number(file.additions ?? 0),
                deletions: Number(file.deletions ?? 0),
              },
            ]),
          ),
        },
        lists.stillOpen,
      ),
      extensions,
      lists.extensionSplit.listed,
      humanCopy,
      shown.has("extensions"),
    ),
    job.id,
    shown,
  );
}

/** Throws rather than post text with a character the review may not have. */
function assertPostableCopy(body: string, comments: { body: string }[]): void {
  if (
    hasForbiddenCopy(body) ||
    hasForbiddenCopy(ACCESS_DENIED_BODY) ||
    comments.some((comment) => hasForbiddenCopy(comment.body))
  ) {
    throw new Error("review body contains forbidden copy characters");
  }
}

/** The event the review is posted with. */
function reviewEvent(input: {
  stored: FindingRow[];
  mode: ReviewBlocking;
  extensions: ExtensionReport;
  asComment: boolean;
  missing: number;
  metadata: ReviewMetadata;
  gaps: CoverageGap[];
  openBlocking: FindingRow[];
}): { event: ReturnType<typeof appReviewEvent>; held: FindingRow[] } {
  const found = reviewEventWithExtensions(
    appReviewEvent(input.stored, input.mode),
    input.extensions,
  );
  // Findings cannot speak for a file the model never received, so a review
  // with one never approves. A finding nobody could read may be a blocking
  // one. Nor does a round while earlier rounds left something out, or while a
  // blocking finding is still open.
  const held =
    !input.asComment && found === "APPROVE" ? input.openBlocking : [];
  const withheld =
    input.missing > 0 ||
    Boolean(input.metadata.unreadableFindings) ||
    input.gaps.length > 0 ||
    held.length > 0;
  const event =
    input.asComment || (found === "APPROVE" && withheld) ? "COMMENT" : found;
  return { event, held };
}

type ReviewPayload = {
  commit_id: string;
  body: string;
  event: ReturnType<typeof appReviewEvent>;
  comments: (
    | ReviewComment
    | ReturnType<typeof splitExtensionFindings>["comments"][number]
  )[];
};

/** How one post is going: the note of an approval turned into a comment, and
 * whether GitHub answered 422 and the review is being posted again. */
type PostState = { held?: string; reposting: boolean };

/** One review POST. An approval of a commit that is no longer the head is
 * posted as a comment saying so. */
async function sendReview(
  client: GitHubClient,
  job: JobRow,
  headSha: string,
  log: LogFn,
  state: PostState,
  reviews: string,
  review: ReviewPayload,
): Promise<Json> {
  if (review.event === "APPROVE") {
    state.held ??= await headNote(client, job, headSha, log);
  }
  if (!state.held) return await post(client, reviews, review);
  return await post(client, reviews, {
    ...review,
    body: `${state.held}\n\n${review.body}`,
    event: "COMMENT",
  });
}

/** Posts the review, and once more without the comments GitHub could not
 * place when it answers 422. */
async function sendReviewWithRepost(
  client: GitHubClient,
  job: JobRow,
  files: Json[],
  log: LogFn,
  state: PostState,
  payload: ReviewPayload,
): Promise<Json> {
  const reviews = `repos/${job.repo}/pulls/${job.pr_number}/reviews`;
  const headSha = payload.commit_id;
  try {
    return await sendReview(client, job, headSha, log, state, reviews, payload);
  } catch (error) {
    if (!(error instanceof GitHubHttpError && error.status === 422)) {
      throw error;
    }
    const { body, comments } = payload;
    // A comment on a file without a patch is the likely cause. With none,
    // GitHub does not say which one it could not place, so all of them move.
    const undiffed = commentsWithoutDiff(comments, files);
    const moved = undiffed.length > 0 ? undiffed : comments;
    log(
      "info",
      `review rejected, posting again with ${moved.length} comment(s) in the body`,
    );
    state.reposting = true;
    return await sendReview(client, job, headSha, log, state, reviews, {
      ...payload,
      body: bodyWithMovedComments(body, moved, undiffed.length > 0),
      comments: comments.filter((comment) => !moved.includes(comment)),
    });
  }
}

/** Stores the id GitHub gave each new inline comment. */
async function storeCommentIds(
  client: GitHubClient,
  job: JobRow,
  stored: FindingRow[],
  byRow: Map<string, InlineComment>,
): Promise<void> {
  try {
    const listed = await client.pages<Json>(
      `repos/${job.repo}/pulls/${job.pr_number}/comments`,
    );
    for (const row of stored) {
      const comment = byRow.get(row.id);
      if (row.posted_comment_id || !row.path || !comment) continue;
      const hit = listed.find(
        (item) =>
          String(item.path ?? "") === row.path &&
          Number(item.line ?? item.original_line ?? 0) ===
            comment.anchor.line &&
          sameBody(String(item.body ?? ""), comment.body),
      );
      if (hit?.id) setFindingPosted(row.id, String(hit.id));
    }
  } catch {
    // Comment ids are used for later replies. Missing them does not
    // fail the review that already posted.
  }
}

/** Records on the review row why its post failed. */
function recordPostFailure(
  reviewId: string,
  error: unknown,
  reposting: boolean,
  log: LogFn,
): void {
  if (reposting) {
    // No issue comment stands in for a review: it would not block.
    log("error", `the review was not posted: ${redact(String(error))}`);
  } else if (isAccessDenied(error) || isRateLimited(error)) {
    // The AI result and its cost are already stored. Only the post failed,
    // so this is not an AI failure and nothing claims the review was posted.
    setReviewStatus(reviewId, "not_posted");
    log("info", `GitHub rejected the review post: ${redact(String(error))}`);
    return;
  }
  setReviewStatus(reviewId, "failed");
}

/** Posts the review and records on its row how the post went. */
async function postReview(input: {
  client: GitHubClient;
  job: JobRow;
  reviewId: string;
  files: Json[];
  log: LogFn;
  metadata: ReviewMetadata;
  missing: number;
  stored: FindingRow[];
  byRow: Map<string, InlineComment>;
  payload: ReviewPayload;
}): Promise<{ approvalHeld: boolean }> {
  const { client, job, reviewId, files, log, metadata } = input;
  const { missing, stored, byRow, payload } = input;
  // A failed review is posted and still counts as failed, so no later round
  // treats its commit as reviewed.
  const postedStatus = metadata.unreadable ? "failed" : "posted";
  // Stored before the post, so a restart and a late approval know about it.
  setReviewStatus(reviewId, "posting", { missing_files: missing });
  const state: PostState = { reposting: false };
  try {
    const posted = await sendReviewWithRepost(
      client,
      job,
      files,
      log,
      state,
      payload,
    );
    setReviewStatus(reviewId, postedStatus, {
      posted_review_id: String(posted.id ?? ""),
      findings_count: stored.length,
      duration_ms: metadata.durationMs,
    });
    await storeCommentIds(client, job, stored, byRow);
    log("info", `posted review ${posted.id}`);
  } catch (error) {
    recordPostFailure(reviewId, error, state.reposting, log);
    throw error;
  }
  return { approvalHeld: state.held !== undefined };
}

async function publish(
  client: GitHubClient,
  job: JobRow,
  reviewId: string,
  headSha: string,
  files: Json[],
  log: LogFn,
  metadata: ReviewMetadata,
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
  extensions: ExtensionReport = EMPTY_REPORT,
  fork = false,
  /** What no round has covered yet, after this round, and this round's
   * number. Anything on it keeps the approval back. */
  record: { gaps: CoverageGap[]; round: number } = { gaps: [], round: 0 },
): Promise<{ approvalHeld: boolean }> {
  const sorted = await sortStoredFindings(client, job, reviewId, log);
  const { stored, repeats, freshRows } = sorted;
  const inline = inlineComments(job.repo, freshRows, files);
  const lists = reviewLists(stored, files, extensions, record);
  const asComment = postsAsComment(job.repo, metadata, fork);
  const missing = missingFiles(metadata);
  const body = markedReviewBody({
    job,
    files,
    metadata,
    extensions,
    record,
    lists,
    asComment,
    missing,
  });
  const comments = [...inline.comments, ...lists.extensionSplit.comments];
  assertPostableCopy(body, comments);
  for (const row of repeats) {
    setFindingPosted(row.id, row.thread_comment_id ?? "");
  }
  const { event, held } = reviewEvent({
    stored,
    mode,
    extensions,
    asComment,
    missing,
    metadata,
    gaps: record.gaps,
    openBlocking: openBlockingFindings(job.repo, job.pr_number!, mode),
  });
  const posted = await postReview({
    client,
    job,
    reviewId,
    files,
    log,
    metadata,
    missing,
    stored,
    byRow: inline.byRow,
    payload: {
      commit_id: headSha,
      body: held.length ? `${openBlockingNote(held)}\n\n${body}` : body,
      event,
      comments,
    },
  });
  // The check run of a held approval is not a success either.
  return { approvalHeld: posted.approvalHeld || held.length > 0 };
}

/** True when this App's own review of this commit is among the reviews.
 * Its body names the job (`- Activity: <id>`) and the version, or carries the
 * hidden marker when those lines are turned off, which another
 * bot's review of the same commit does not carry, and its author is this
 * App's bot when that login is known. Without the login the body alone
 * decides. */
export function ownReviewOfHead(
  reviews: Json[],
  headSha: string,
  botLogin?: string,
): boolean {
  return reviews.some((item) => {
    const user = item.user as Json | undefined;
    const body = String(item.body ?? "");
    return (
      String(item.commit_id ?? "") === headSha &&
      String(user?.type ?? "") === "Bot" &&
      (botLogin === undefined || String(user?.login ?? "") === botLogin) &&
      isOwnReviewBody(body)
    );
  });
}

export async function reconcileReview(
  job: JobRow,
  log: LogFn,
  client: GitHubClient,
): Promise<void> {
  const review = getReviewByJobId(job.id);
  if (!review || review.status === "drafting" || review.status === "failed") {
    await runReviewJob(job, log, client);
    return;
  }
  if (review.status === "posted" || review.status === "access_denied") {
    log("info", `already ${review.status}, nothing to post`);
    return;
  }
  if (review.status !== "posting" || job.pr_number === null) {
    log("info", `unhandled status ${review.status}, not posting again`);
    return;
  }
  const listed = await client.pages<Json>(
    `repos/${job.repo}/pulls/${job.pr_number}/reviews`,
  );
  // Our review names its job in the metadata. Another bot's review of the
  // same commit is not ours.
  const match = listed.find((item) => {
    const user = item.user as Json | undefined;
    return (
      String(item.commit_id ?? "") === review.head_sha &&
      String(user?.type ?? "") === "Bot" &&
      isReviewOfJob(String(item.body ?? ""), job.id)
    );
  });
  const findings = listFindingsForReview(review.id);
  if (match) {
    const unreadable = String(match.body ?? "").includes(
      UNREADABLE_ANSWER_SUMMARY,
    );
    setReviewStatus(review.id, unreadable ? "failed" : "posted", {
      posted_review_id: String(match.id ?? ""),
      findings_count: findings.length,
    });
    log("info", `reconciled existing GitHub review ${match.id}`);
    // The process died before it closed the check run. Left as it is, the
    // pull request waits on it forever.
    const open = findings.filter((finding) => finding.state !== "closed");
    const gaps = earlierCoverageGaps(
      job.pr_number === null ? [] : prCoverageGaps(job.repo, job.pr_number),
      review.round,
    );
    const outcome = checkOutcome(
      open.length,
      review.missing_files ?? 0,
      UNREADABLE_NOTE.exec(String(match.body ?? ""))?.[0],
      gaps.length ? coverageGapSummary(gaps) : undefined,
    );
    const approvalHeld = [
      MOVED_HEAD_NOTE,
      UNREAD_HEAD_NOTE,
      OPEN_BLOCKING_NOTE,
    ].some((note) => String(match.body ?? "").includes(note));
    await finishCheck(
      client,
      job,
      review.check_run_id ?? undefined,
      unreadable ? "failure" : approvalHeld ? "neutral" : outcome.conclusion,
      unreadable ? "Review failed." : outcome.title,
      findings,
      log,
      unreadable ? UNREADABLE_ANSWER_SUMMARY : outcome.summary,
    );
    return;
  }
  setReviewStatus(review.id, "failed");
  log("info", "posting crashed and no matching GitHub review was found");
  await finishCheck(
    client,
    job,
    review.check_run_id ?? undefined,
    "failure",
    "Review job failed.",
    findings,
    log,
    `This commit was not reviewed. The server restarted before the review was posted. See the dashboard: ${dashboardOrigin()}/activity/${job.id}\n\n${SKIP_HINT}`,
  );
  // A failed job, not a done one: the dashboard offers Retry, and the result
  // is not lost without a word.
  throw new Error(
    "The server restarted before the review was posted, and GitHub has no review for this commit.",
  );
}

export async function runReviewJob(
  job: JobRow,
  log: LogFn,
  client?: GitHubClient,
  ai?: AiProvider,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await withRetrySignal(signal, () =>
      runReviewJobCore(job, log, client, ai, signal),
    );
  } catch (error) {
    const review = getReviewByJobId(job.id);
    // A review that stopped before it posted would read as running forever.
    // A row that got as far as posting keeps the status the post path set.
    if (review?.status === "drafting") {
      setReviewStatus(review.id, signal?.aborted ? "canceled" : "failed");
    }
    let github = client;
    if (!github && review?.check_run_id) {
      const repo = getRepo(job.repo);
      if (repo?.installation_id) {
        try {
          github = clientFor(repo.installation_id);
        } catch {
          // The original review error is more useful to the job log.
        }
      }
    }
    if (github && review?.check_run_id) {
      await finishCheck(
        github,
        job,
        review.check_run_id,
        "failure",
        "Review job failed.",
        listFindingsForReview(review.id),
        log,
        `This commit was not reviewed. See the error on the dashboard: ${dashboardOrigin()}/activity/${job.id}\n\n${SKIP_HINT}`,
      );
    }
    throw error;
  }
}

/** Says on the pull request that its review waited too long, once, and
 * cancels the job with that reason. */
async function skipQueuedTooLong(
  job: JobRow,
  github: GitHubClient,
  log: LogFn,
): Promise<void> {
  const prNumber = job.pr_number!;
  log(
    "info",
    "this review waited longer than the queue limit, so it is skipped",
  );
  // Only a note that is on the pull request counts. A job that could not
  // claim the note, because another job is posting it, has not noted anything
  // itself and leaves its skip as one that does not count: if the other post
  // fails, a later job tries again.
  let noted = alreadyNoted(job.repo, prNumber);
  if (!noted && claimNote(job.repo, prNumber)) {
    try {
      await post(github, `repos/${job.repo}/issues/${prNumber}/comments`, {
        body: QUEUED_TOO_LONG_NOTE,
      });
      noted = true;
    } catch (error) {
      log(
        "warn",
        `could not post the queued too long note: ${redact(String(error))}`,
      );
    } finally {
      releaseNote(job.repo, prNumber);
    }
  }
  // A note that failed leaves a skip that does not count as one.
  cancelJob(job.id, noted ? QUEUED_TOO_LONG : QUEUED_TOO_LONG_NO_NOTE);
}

/** Triggers that mean a person asked for this review. They run even when the
 * head already has one. */
const EXPLICIT_REQUESTS = new Set([
  "request-label",
  "request-comment",
  "manual",
]);

/** The arguments a review job was queued with. The steps below fill in the
 * round and the scope as they learn them. */
interface ReviewJobArgs {
  trigger?: string;
  scope?: string;
  sinceCommit?: string;
  round?: number;
  requestReaction?: string;
  model?: string;
  /** A person asked for one review of the whole pull request on a
   * repository with incremental scope. The repository keeps its scope. */
  full?: boolean;
}

type ReviewScope = "incremental" | "whole-pr";

/** The GitHub client of a review job, or nothing when the job ends before the
 * pull request is read: it waited too long, or its review only has to be
 * reconciled. */
async function connectReviewJob(
  job: JobRow,
  log: LogFn,
  client: GitHubClient | undefined,
) {
  if (job.pr_number === null) {
    throw new Error("review job is missing a pull request number");
  }
  const repo = getRepo(job.repo);
  const installationId =
    repo?.installation_id ?? (await resolveInstallationId(job.repo));
  if (!client && installationId === undefined) {
    throw new Error(`no GitHub App installation stored for ${job.repo}`);
  }
  const github = client ?? clientFor(installationId!);
  // A review that waited longer than the queue limit is skipped before it
  // asks GitHub for anything. A job that already has a review row is a rerun
  // after a restart, not a late start.
  if (!getReviewByJobId(job.id) && waitedTooLong(job)) {
    await skipQueuedTooLong(job, github, log);
    return undefined;
  }
  // The checkout for scope and codegraph clones with the App token, not the
  // machine's own git login, so a private repository keeps its scope.
  if (github.gitToken) setGitHubAuth(job.repo, () => github.gitToken!());
  const existing = getReviewByJobId(job.id);
  if (
    existing &&
    (existing.status === "posting" ||
      existing.status === "posted" ||
      existing.status === "access_denied")
  ) {
    await reconcileReview(job, log, github);
    return undefined;
  }

  return { github, existing, prNumber: job.pr_number };
}

/** The job's arguments, options and pull request, or nothing when there is
 * nothing to review. */
async function loadReviewRequest(
  job: JobRow & { pr_number: number },
  github: GitHubClient,
  existing: ReviewRow | undefined,
  log: LogFn,
) {
  const args = JSON.parse(job.args || "{}") as ReviewJobArgs;
  const options = reviewOptionsForJob(job.repo, job.pr_number, args, (text) =>
    log("info", text),
  );
  const pr = await getPull(github, job.repo, job.pr_number);
  // The dashboard shows the title and filters by author without asking
  // GitHub again.
  rememberPullTitle(
    job.repo,
    job.pr_number,
    pr.title,
    pr.user?.login,
    isForkPull(pr, job.repo),
  );
  if (args.trigger === "request-comment" && !existing) {
    const blocked = requestedReviewBlocked(job.repo, pr);
    if (blocked) {
      log("info", `the review request was not run: ${blocked}`);
      return undefined;
    }
  }
  // A maintainer asked for this review by label or comment: acknowledge it.
  // Best effort, a missing reaction must never fail the review itself.
  if (args.requestReaction && !existing) {
    try {
      await post(github, args.requestReaction, { content: "eyes" });
    } catch (error) {
      log("warn", `could not react to the review request: ${String(error)}`);
    }
  }
  const headSha = pr.head?.sha ?? "";
  const mergeBase = pr.base?.sha ?? "";
  let priorReviews: Json[] | undefined;
  if (!existing) {
    const last = latestPostedReview(job.repo, job.pr_number);
    // A review or comment that arrived while a review of this head was
    // running queued this job. That review has posted by now. So does a
    // second delivery of the same push, or a job that waited out a rate limit
    // while another job reviewed the same head. Only a person's own request
    // asks for a review of a head that has one.
    if (
      !EXPLICIT_REQUESTS.has(args.trigger ?? "manual") &&
      last?.head_sha === headSha
    ) {
      log("info", "this head was already reviewed, nothing new to review");
      return undefined;
    }
    // app.db may not remember a review that GitHub holds: a restored backup,
    // a new database. This App's own review of this head, found on GitHub, is
    // the same answer. The list is the one the reviewer reads anyway, so it
    // is kept and handed over, and this costs no request.
    if (!EXPLICIT_REQUESTS.has(args.trigger ?? "manual")) {
      priorReviews = await github.pages<Json>(
        `repos/${job.repo}/pulls/${job.pr_number}/reviews`,
      );
      // A review that looks like ours is on the commit. Only then is this
      // App's login asked (once for each App), so a review with nothing on
      // GitHub costs no request. When the login cannot be had the body
      // decides.
      if (ownReviewOfHead(priorReviews, headSha)) {
        const botLogin = await github.botLogin?.().catch(() => undefined);
        if (
          botLogin === undefined ||
          ownReviewOfHead(priorReviews, headSha, botLogin)
        ) {
          log(
            "info",
            "GitHub already holds this app's review of this head, nothing new to review",
          );
          return undefined;
        }
      }
    }
    // Round and base come from the review that posted last, read now rather
    // than when the job was queued: a review may have posted in between.
    if (args.round === undefined) {
      Object.assign(args, roundArgs(job.repo, last));
    }
    if (args.full) {
      args.scope = "whole-pr";
      delete args.sinceCommit;
    }
  } else if (
    args.round === undefined &&
    !args.full &&
    getRepo(job.repo)?.review_scope === "smart"
  ) {
    // A job run again after a restart decides as its first run did. Its own
    // review has not posted, so the last posted one is the round before.
    Object.assign(
      args,
      roundArgs(job.repo, latestPostedReview(job.repo, job.pr_number)),
    );
  }
  return { args, options, pr, headSha, mergeBase, priorReviews };
}

/** The review row and its check run, on the head GitHub has now. */
async function openReviewRound(input: {
  job: JobRow & { pr_number: number };
  github: GitHubClient;
  existing: ReviewRow | undefined;
  args: ReviewJobArgs;
  options: Options;
  headSha: string;
  mergeBase: string;
  log: LogFn;
}) {
  const { job, github, existing, args, options, headSha, mergeBase, log } =
    input;
  // A `smart` repository decides for each round. It starts as incremental
  // and widens in a later step, once the reasons for a whole read are known.
  const smart = args.scope === "smart";
  let scope: ReviewScope =
    args.scope === "incremental" || smart ? "incremental" : "whole-pr";
  if (scope === "incremental" && !args.sinceCommit) {
    scope = "whole-pr";
  }
  let reviewBase =
    scope === "incremental" && args.sinceCommit ? args.sinceCommit : mergeBase;
  const subject = getOrCreatePrSubject(job.repo, job.pr_number);
  const reviewId = existing?.id ?? crypto.randomUUID();
  if (!existing) {
    insertReview({
      id: reviewId,
      repo: job.repo,
      prNumber: job.pr_number,
      jobId: job.id,
      headSha,
      baseSha: reviewBase,
      scope,
      model: options.highModel ?? "unknown",
      trigger: args.trigger,
      round: args.round ?? 1,
      subjectId: subject.id,
    });
  }
  let checkRunId = existing?.check_run_id;
  // A rerun after a restart: the author pushed while the server was down.
  // The row and its check run belong to the old commit. Close that check
  // and review the head GitHub has now, on a check run of its own.
  if (existing?.head_sha && existing.head_sha !== headSha) {
    log(
      "info",
      `the head moved from ${(existing.head_sha ?? "").slice(0, 7)} to ${headSha.slice(0, 7)} while the server was down, reviewing the new head`,
    );
    if (checkRunId) {
      await finishCheck(
        github,
        job,
        checkRunId,
        "neutral",
        "Superseded by a newer commit",
        [],
        log,
        "The server restarted during this review, and the newer commit on this pull request is reviewed instead.",
      );
    }
    setReviewHead(reviewId, headSha, reviewBase, scope);
    checkRunId = undefined;
  }
  let checkInProgress = false;
  if (!checkRunId) {
    checkRunId = await startCheck(github, job, reviewId, headSha, log);
    checkInProgress = checkRunId !== undefined;
  }
  return {
    smart,
    scope,
    reviewBase,
    subject,
    reviewId,
    checkRunId,
    checkInProgress,
  };
}

/** The companions and what changed around the pull request since the last
 * round. A smart round may already widen to the whole pull request here. */
async function readRoundContext(input: {
  job: JobRow & { pr_number: number };
  github: GitHubClient;
  pr: GitHubPull;
  args: ReviewJobArgs;
  smart: boolean;
  scope: ReviewScope;
  reviewBase: string;
  mergeBase: string;
  subjectId: string;
  log: LogFn;
}) {
  const { job, github, pr, args, smart, mergeBase, log } = input;
  let { scope, reviewBase } = input;
  // Companion pull requests, each read with the App client of its own
  // installation. A companion that changed since the last round rechecks
  // the carried findings. An incremental round still reads only what
  // changed: the change goes on the pull request's record and keeps the
  // approval back until a whole-pr round.
  const companions = await appReviewCompanions({
    repo: job.repo,
    pr,
    github,
    log,
    clientFor: async (name) => {
      const id = await resolveInstallationId(name);
      return id === undefined ? undefined : clientFor(id);
    },
  });
  const subjectRevision = getSubjectRevision(input.subjectId);
  const companionChanged = companionsChangedSince(
    subjectRevision,
    companions.records,
  );
  const guidesBefore = await loadGuides(job.repo);
  // A guide rebuilt after the previous review invalidates that review's
  // verdicts and its "unchanged" suppression. A whole-pr round starts fresh:
  // carry-over off, every changed file back in scope, so a stale finding can
  // never mask a new one. An incremental round never widens on its own: it
  // reads what changed, rechecks the carried findings against the new guide,
  // and the rebuild goes on the record, which keeps the approval back until
  // a whole-pr round.
  // An imported round is the exception: its findings were promised to the
  // team, and the server often builds newer guides before its first review.
  // They are carried and judged again, and no file is left out as unchanged.
  const guideRebuilt =
    subjectRevision !== undefined &&
    guideRebuiltSince(
      subjectRevision.guide_built_at,
      guidesBefore.guideBuiltAt,
    );
  const imported =
    subjectRevision !== undefined &&
    getReview(subjectRevision.review_id)?.trigger === IMPORT_TRIGGER;
  let wholeReason: WholeReason | undefined;
  if (smart) {
    wholeReason = wholeReasonBefore({
      sinceCommit: args.sinceCommit,
      guideRebuilt: guideRebuilt && !imported,
      companionChanged,
      gaps: getCoverageGaps(input.subjectId),
      blocked: standingFindings(job.repo, job.pr_number).blocks,
    });
    if (wholeReason) {
      scope = "whole-pr";
      reviewBase = mergeBase;
    }
  }
  const guideGap = scope === "incremental" && guideRebuilt && !imported;
  if (guideGap) {
    log(
      "info",
      "the review guide was rebuilt, reviewing what changed and keeping the approval back",
    );
  }
  if (companionChanged && scope === "incremental") {
    log(
      "info",
      "a companion changed, reviewing what changed and keeping the approval back",
    );
  }
  return {
    scope,
    reviewBase,
    companions,
    subjectRevision,
    companionChanged,
    guidesBefore,
    guideRebuilt,
    imported,
    wholeReason,
    guideGap,
  };
}

/** What the changes since the last round show, or why they cannot be read. */
async function readChangesSinceRound(input: {
  job: JobRow;
  github: GitHubClient;
  sinceCommit: string;
  headSha: string;
  log: LogFn;
}) {
  const { job, github, sinceCommit, headSha, log } = input;
  let files: Json[] = [];
  let snapshot: Snapshot | undefined;
  // Set when GitHub cannot give the changes since the last round. The round
  // then reviews nothing rather than the whole pull request.
  let unreadDifference: DifferenceReason | undefined;
  // The head the last round read is no longer behind this one. The
  // comparison then does not show what was taken back.
  let rewritten = false;
  try {
    const compare = await github.request<Json>(
      `repos/${job.repo}/compare/${sinceCommit}...${headSha}`,
    );
    files = (compare.files as Json[]) ?? [];
    rewritten = compare.status === "diverged" || compare.status === "behind";
    // The compare endpoint lists at most 300 files and does not say
    // that it left some out, so a full answer may be a cut one.
    if (files.length >= COMPARE_FILE_CAP) {
      log(
        "info",
        "the compare answer is at GitHub's 300-file cap, the changes since the last round cannot be read",
      );
      unreadDifference = "cap";
      files = [];
    } else {
      snapshot = {
        base: sinceCommit,
        commit: headSha,
        before: "9999-12-31T23:59:59.999Z",
      };
    }
  } catch (error) {
    if (
      isAccessDenied(error) ||
      (error instanceof GitHubHttpError &&
        !error.rateLimited &&
        (error.status === 403 || error.status === 404))
    ) {
      log(
        "info",
        "incremental compare unavailable, the changes since the last round cannot be read",
      );
      unreadDifference =
        error instanceof GitHubHttpError && error.status === 404
          ? "gone"
          : "refused";
    } else {
      throw error;
    }
  }
  return { files, snapshot, unreadDifference, rewritten };
}

function readPullFiles(github: GitHubClient, job: JobRow): Promise<Json[]> {
  return github.pages<Json>(`repos/${job.repo}/pulls/${job.pr_number}/files`);
}

/** A round that reads the whole pull request, in the shape of a round that
 * reads the changes. */
async function readWholePull(github: GitHubClient, job: JobRow) {
  return {
    files: await readPullFiles(github, job),
    snapshot: undefined,
    unreadDifference: undefined,
    rewritten: false,
  };
}

/** The pull request's file list. A round that read the changes reads it here.
 * So does a smart round whose changes cannot be read, which goes on to read
 * the whole pull request. Any other round already has it in `files`. */
async function readSmartRoundFiles(input: {
  job: JobRow;
  github: GitHubClient;
  smart: boolean;
  files: Json[];
  snapshot: Snapshot | undefined;
  unreadDifference: DifferenceReason | undefined;
}): Promise<Json[]> {
  const { job, github, smart, files, snapshot, unreadDifference } = input;
  return snapshot || (smart && unreadDifference)
    ? await readPullFiles(github, job)
    : files;
}

/** What the comparison shows can widen a smart round too: the changes cannot
 * be read, or they are most of the pull request anyway. */
function widenSmartRound(input: {
  job: JobRow;
  pr: GitHubPull;
  options: Options;
  sinceCommit: string;
  subjectRevision: ReturnType<typeof getSubjectRevision>;
  wholeReason: WholeReason | undefined;
  compared: Json[];
  publishFiles: Json[];
  unreadDifference: DifferenceReason | undefined;
  rewritten: boolean;
}): {
  wholeReason: WholeReason | undefined;
  changesReason: string | undefined;
} {
  const { job, pr, options, sinceCommit, subjectRevision } = input;
  const { compared, publishFiles, unreadDifference, rewritten } = input;
  let { wholeReason } = input;
  // Why a smart round that read only the changes found that enough.
  let changesReason: string | undefined;
  if (unreadDifference) {
    wholeReason = { difference: unreadDifference, since: sinceCommit };
  } else {
    const pull = readableFiles(job.repo, publishFiles, options);
    const now = githubPullRequestToRevision(publishFiles, pr, "");
    const touched = pullChanges({
      compared,
      before: subjectRevision
        ? restorePatches(parseRevisionFiles(subjectRevision), now)
        : [],
      now: now.files,
    });
    const changes = readableFiles(job.repo, touched, options);
    if (mostlyNew(compared, pull)) {
      wholeReason = "half";
    } else if (changes.length > 0) {
      if (!rewritten && onlyText(changes)) {
        changesReason = "only text and comments changed since then";
      } else if (pull.length >= LARGE_PULL_FILES) {
        wholeReason = { largePull: pull.length, rewritten };
      } else {
        changesReason = `the pull request has fewer than ${LARGE_PULL_FILES} files and less than half of its changed lines are new`;
      }
    } else if (touched.length > 0) {
      changesReason =
        "only files the repository's exclude setting leaves out changed since then";
    }
  }
  return { wholeReason, changesReason };
}

/** Ends the round when GitHub denied its files. Any other error is thrown. */
async function endOnAccessDenied(input: {
  error: unknown;
  job: JobRow;
  github: GitHubClient;
  reviewId: string;
  checkRunId: string | undefined;
  log: LogFn;
}): Promise<undefined> {
  const { error, job, github, reviewId, checkRunId, log } = input;
  if (!isAccessDenied(error)) throw error;
  await denyAccess(github, job, reviewId, log, checkRunId);
  return undefined;
}

type ReviewDiffInput = {
  job: JobRow & { pr_number: number };
  github: GitHubClient;
  pr: GitHubPull;
  args: ReviewJobArgs;
  options: Options;
  smart: boolean;
  scope: ReviewScope;
  reviewBase: string;
  mergeBase: string;
  headSha: string;
  reviewId: string;
  checkRunId: string | undefined;
  subjectRevision: ReturnType<typeof getSubjectRevision>;
  wholeReason: WholeReason | undefined;
  log: LogFn;
};

/** The files of this round and of the pull request, or nothing when GitHub
 * denied them. A smart round may widen once the changes are known. */
async function collectReviewDiff(input: ReviewDiffInput) {
  const { job, github, args, smart, mergeBase } = input;
  let { scope, reviewBase, wholeReason } = input;
  let changesReason: string | undefined;
  try {
    const since = scope === "incremental" ? args.sinceCommit : undefined;
    let { files, snapshot, unreadDifference, rewritten } = since
      ? await readChangesSinceRound({ ...input, sinceCommit: since })
      : await readWholePull(github, job);
    const publishFiles = await readSmartRoundFiles({
      job,
      github,
      smart,
      files,
      snapshot,
      unreadDifference,
    });
    if (smart && since) {
      ({ wholeReason, changesReason } = widenSmartRound({
        ...input,
        sinceCommit: since,
        compared: files,
        publishFiles,
        unreadDifference,
        rewritten,
      }));
      if (wholeReason) {
        scope = "whole-pr";
        reviewBase = mergeBase;
        files = publishFiles;
        snapshot = undefined;
        unreadDifference = undefined;
      }
    }
    return {
      scope,
      reviewBase,
      wholeReason,
      changesReason,
      snapshot,
      files,
      publishFiles,
      unreadDifference,
    };
  } catch (error) {
    return await endOnAccessDenied({ ...input, error });
  }
}

/** The round whose changes GitHub cannot give: it says so and reviews
 * nothing. */
async function postUnreadDifference(input: {
  job: JobRow;
  github: GitHubClient;
  reviewId: string;
  subject: { id: string };
  headSha: string;
  since: string;
  round: number;
  reason: DifferenceReason;
  fork: boolean;
  checkRunId: string | undefined;
  startedAt: number;
  log: LogFn;
}): Promise<void> {
  const { job, github, reviewId, subject, headSha, since, round } = input;
  const { reason, fork, checkRunId, startedAt, log } = input;
  try {
    await publishUnreadDifference(github, job, {
      reviewId,
      subjectId: subject.id,
      headSha,
      since,
      round,
      reason,
      fork,
      checkRunId,
      startedAt,
      log,
    });
  } catch (error) {
    if (isAccessDenied(error)) {
      await denyAccess(github, job, reviewId, log, checkRunId);
      return;
    }
    throw error;
  }
}

/** Records what the round reads, starts its check and says the scope. */
async function announceReview(input: {
  job: JobRow & { pr_number: number };
  github: GitHubClient;
  existing: ReviewRow | undefined;
  args: ReviewJobArgs;
  smart: boolean;
  scope: ReviewScope;
  reviewBase: string;
  reviewId: string;
  checkRunId: string | undefined;
  checkInProgress: boolean;
  wholeReason: WholeReason | undefined;
  changesReason: string | undefined;
  log: LogFn;
}) {
  const { job, github, existing, args, smart, scope, reviewBase } = input;
  const { reviewId, checkRunId, checkInProgress, log } = input;
  const { wholeReason, changesReason } = input;
  // A run again keeps the row, and a `smart` round may decide anew.
  if (!existing || smart) {
    setReviewScope(reviewId, scope, reviewBase);
  }

  if (!checkInProgress) {
    await updateCheck(
      github,
      job,
      checkRunId,
      {
        status: "in_progress",
        started_at: new Date().toISOString(),
      },
      log,
    );
  }
  // A whole review that was asked for decides nothing, and a `smart`
  // repository still says what it read and why.
  const askedWhole =
    args.full === true && getRepo(job.repo)?.review_scope === "smart";
  const scopeNote =
    smart || askedWhole
      ? smartScopeNote(
          askedWhole ? "asked" : wholeReason,
          args.sinceCommit,
          changesReason,
        )
      : undefined;
  if (scopeNote) log("info", scopeNote);
  log("info", `reviewing ${job.repo}#${job.pr_number}`);
  return scopeNote;
}

/** What the model is given from the last round: the carried findings and the
 * files it has already judged. */
async function prepareCarryOver(input: {
  job: JobRow;
  github: GitHubClient;
  pr: GitHubPull;
  scope: ReviewScope;
  files: Json[];
  publishFiles: Json[];
  priorReviews: Json[] | undefined;
  companions: Awaited<ReturnType<typeof appReviewCompanions>>;
  subjectRevision: ReturnType<typeof getSubjectRevision>;
  companionChanged: boolean;
  guidesBefore: Awaited<ReturnType<typeof loadGuides>>;
  guideRebuilt: boolean;
  imported: boolean;
  signal: AbortSignal | undefined;
  log: LogFn;
}) {
  const { job, github, pr, scope, files, publishFiles, priorReviews } = input;
  const { companions, subjectRevision, companionChanged } = input;
  const { guidesBefore, guideRebuilt, imported, signal, log } = input;
  const baseLabel = `origin/${pr.base?.ref ?? "main"}`;
  const revision = githubPullRequestToRevision(publishFiles, pr, baseLabel);
  let carryPrevious: CarryPrevious | null = null;
  // Only an incremental round leaves out what the last round saw, so only
  // it sends the files the last round dropped.
  const catchesUp = scope === "incremental";
  const extras: {
    carryPrompt?: string;
    unchangedPaths?: string[];
    catchesUp?: boolean;
    resend?: Json[];
    signal?: AbortSignal;
    mcpForkRule?: boolean;
    companions?: ReviewCompanions;
    prefetched?: { pull: GitHubPull; files: Json[]; reviews?: Json[] };
  } = {
    catchesUp,
    signal,
    // The reviewer reads the pull request and its files again unless it is
    // given what this job already read, one request pair fewer per review.
    prefetched: {
      pull: pr,
      files: publishFiles,
      ...(priorReviews ? { reviews: priorReviews } : {}),
    },
    mcpForkRule: true,
    ...(companions.extras ? { companions: companions.extras } : {}),
  };
  // A whole-pr round after a rebuilt guide starts fresh. An incremental one
  // carries and rechecks, since it does not read every file again.
  const freshAfterRebuild = guideRebuilt && !imported;
  if (subjectRevision && (!freshAfterRebuild || scope === "incremental")) {
    // An imported round holds a hash in place of each patch.
    const prevFiles = restorePatches(
      parseRevisionFiles(subjectRevision),
      revision,
    );
    const { changed, unchanged } = incrementalDiffPaths(
      revision,
      prevFiles,
      parseVisiblePaths(subjectRevision),
    );
    // An imported round after a rebuilt guide leaves no file out as
    // unchanged.
    const readsAll = guideRebuilt && imported;
    extras.unchangedPaths =
      scope === "incremental" && !readsAll ? unchanged : undefined;
    if (scope === "incremental") {
      // The compare lists only what changed since the last round. A file
      // that round dropped or withheld is not in it when nobody touched it
      // since, so it is sent from the pull request's own file list.
      const due = new Set(
        (readsAll ? revision.files : changed).map((file) => file.path),
      );
      const compared = new Set(files.map((file) => String(file.filename)));
      extras.resend = publishFiles.filter((file) => {
        const path = String(file.filename ?? "");
        return due.has(path) && !compared.has(path);
      });
    }
    // A finding on a companion file has no path, and is never carried.
    const storedRows = listCarryableFindingsForReview(
      subjectRevision.review_id,
    ).filter((row) => row.path !== null);
    const replies = await findingReplies(github, job, storedRows, log);
    carryPrevious = {
      files: prevFiles,
      visiblePaths: parseVisiblePaths(subjectRevision),
      findings: storedRows.map((row) => ({
        id: row.id,
        path: row.path,
        lineFrom: row.line_from,
        lineTo: row.line_to,
        title: row.title,
        bodyMd: row.body_md,
        anchorText: row.anchor_text,
        references: parseStoredReferences(row.references_json),
        severity: row.severity,
        firstSeenReviewId:
          row.first_seen_review_id ?? subjectRevision.review_id,
        replies: replies.get(row.id),
      })),
      guideBuiltAt: subjectRevision.guide_built_at,
    };
    const carryItems = rechecked(
      classifyCarryItems(
        carryPrevious,
        revision,
        carryPrevious.visiblePaths,
        guidesBefore.guideBuiltAt,
      ),
      companionChanged,
    );
    extras.carryPrompt = buildCarryPromptSection(carryItems, revision);
  }
  return { revision, catchesUp, extras, carryPrevious };
}

/** The engine's answer, or nothing when the review was stopped. A failed
 * attempt is recorded and thrown. */
async function runReviewModel(input: {
  job: JobRow & { pr_number: number };
  github: GitHubClient;
  pr: GitHubPull;
  args: ReviewJobArgs;
  options: Options;
  scope: ReviewScope;
  reviewBase: string;
  headSha: string;
  subject: { id: string };
  reviewId: string;
  checkRunId: string | undefined;
  files: Json[];
  snapshot: Snapshot | undefined;
  extras: Awaited<ReturnType<typeof prepareCarryOver>>["extras"];
  ai: AiProvider | undefined;
  signal: AbortSignal | undefined;
  log: LogFn;
}) {
  const { job, github, pr, args, options, scope, reviewBase } = input;
  const { headSha, subject, reviewId, checkRunId, files } = input;
  const { snapshot, extras, ai, signal, log } = input;
  const costTally = emptyTally();
  // The engine's answer carries the last review call's tokens only. A JSON
  // retry and a large diff summary are calls of this review too.
  const tokens = { in: 0, out: 0 };
  let response: Awaited<ReturnType<typeof runReviewEngine>>;
  let extensions: ExtensionReport;
  try {
    ({ review: response, extensions } = await withExtensions(
      appPrContext({
        jobId: job.id,
        repo: job.repo,
        prNumber: job.pr_number,
        headSha,
        baseSha: reviewBase,
        branch: pr.head?.ref || null,
        scope,
        sinceCommit:
          scope === "incremental" ? (args.sinceCommit ?? null) : null,
        trigger: args.trigger ?? "manual",
        round: args.round ?? 1,
        files,
        subjectId: subject.id,
        reviewId,
        signal,
        log: (message) => log("info", message),
      }),
      () =>
        runReviewEngine(
          github,
          options,
          async (call) => {
            addResponseCost(costTally, call);
            tokens.in += call.tokensIn;
            tokens.out += call.tokensOut;
          },
          snapshot,
          ai ?? aiFor(options),
          (message) => log("info", message),
          extras,
        ),
      (result) => reviewResultJson(result, options.reviewBlocking),
    ));
  } catch (error) {
    // A provider throw or an empty/unusable answer is a failed attempt, not a
    // review that found nothing. Its cost is kept when the provider reported
    // one, and the pull request gets one note pointing at the dashboard.
    // A Stop is not a failure: nothing is posted.
    if (signal?.aborted) {
      await stoppedReview(github, job, reviewId, checkRunId, log, costTally);
      return undefined;
    }
    await recordFailedReview(github, job, reviewId, costTally, log);
    throw error;
  }
  // A Stop during the review: the AI call that was running has finished, and
  // nothing is posted or stored. Extensions it cut short would read as failed.
  // The remote job returns the same way.
  if (signal?.aborted) {
    await stoppedReview(github, job, reviewId, checkRunId, log, costTally);
    return undefined;
  }
  return { response, extensions, costTally, tokens };
}

/** Stores the round: its findings, its cost, what it judged and what is still
 * not covered. */
function recordReviewRound(input: {
  job: JobRow & { pr_number: number };
  options: Options;
  args: ReviewJobArgs;
  scope: ReviewScope;
  headSha: string;
  subject: { id: string };
  reviewId: string;
  publishFiles: Json[];
  carry: Awaited<ReturnType<typeof prepareCarryOver>>;
  model: NonNullable<Awaited<ReturnType<typeof runReviewModel>>>;
  companions: Awaited<ReturnType<typeof appReviewCompanions>>;
  subjectRevision: ReturnType<typeof getSubjectRevision>;
  companionChanged: boolean;
  guideGap: boolean;
  log: LogFn;
}) {
  const { job, options, args, scope, headSha, subject, reviewId } = input;
  const { publishFiles, companions, subjectRevision } = input;
  const { companionChanged, guideGap, log } = input;
  const { revision, carryPrevious, extras } = input.carry;
  const { response, extensions, costTally, tokens } = input.model;
  const {
    totalFindings,
    openCount,
    closedCount,
    unreadable,
    unreadableFindings,
    guideBuiltAt,
    visiblePaths,
  } = storeRoundFindings({
    repo: job.repo,
    prNumber: job.pr_number,
    reviewId,
    response,
    revision,
    carryPrevious,
    subjectRevision,
    companionChanged,
    log,
  });
  addExtensionCost(costTally, extensions);
  setReviewStatus(reviewId, "drafting", {
    findings_count: totalFindings,
    open_count: openCount,
    closed_count: closedCount,
    tokens_in: tokens.in,
    tokens_out: tokens.out,
    ...costColumns(settle(costTally)),
  });
  // A failed review saves nothing: the next round reads these files again.
  if (!unreadable)
    saveSubjectRevision({
      subjectId: subject.id,
      reviewId,
      files: revision.files,
      // A file skipped as unchanged this round stays judged for the next one.
      visiblePaths: [
        ...visiblePathsToSave(
          carryPrevious?.visiblePaths,
          extras.unchangedPaths,
          visiblePaths,
        ),
      ],
      guideBuiltAt,
      companions: companions.records,
    });
  // What no round has covered yet. A failed round changes nothing: the next
  // round reads its files again.
  const round = args.round ?? 1;
  const gaps = unreadable
    ? getCoverageGaps(subject.id)
    : nextCoverageGaps(getCoverageGaps(subject.id), {
        scope: scope === "incremental" ? "incremental" : "whole-pr",
        round,
        head: headSha,
        read: visiblePaths,
        reviewable: reviewablePaths(job.repo, publishFiles, options, response),
        unread: response.coverage
          ? [...response.coverage.dropped, ...response.coverage.withheld]
          : [],
        unreadableFindings: unreadableFindings ?? 0,
        guideRebuilt: guideGap,
        companionChanged,
      });
  if (!unreadable) setCoverageGaps(subject.id, gaps);
  return {
    totalFindings,
    closedCount,
    unreadable,
    unreadableFindings,
    gaps,
    round,
  };
}

/** Posts the review, then ends the check run the way the round came out. */
async function postReviewRound(input: {
  job: JobRow;
  github: GitHubClient;
  pr: GitHubPull;
  options: Options;
  headSha: string;
  reviewId: string;
  checkRunId: string | undefined;
  publishFiles: Json[];
  catchesUp: boolean;
  response: Awaited<ReturnType<typeof runReviewEngine>>;
  extensions: ExtensionReport;
  companions: Awaited<ReturnType<typeof appReviewCompanions>>;
  stored: ReturnType<typeof recordReviewRound>;
  scopeNote: string | undefined;
  startedAt: number;
  log: LogFn;
}): Promise<void> {
  const { job, github, pr, options, headSha, reviewId, checkRunId } = input;
  const { publishFiles, catchesUp, response, extensions } = input;
  const { companions, scopeNote, startedAt, log } = input;
  const { totalFindings, unreadable, unreadableFindings, gaps, round } =
    input.stored;
  log("info", `publishing ${totalFindings} finding(s) to GitHub`);
  const { approvalHeld } = await publish(
    github,
    job,
    reviewId,
    headSha,
    publishFiles,
    log,
    {
      jobId: job.id,
      model: options.highModel ?? "unknown",
      durationMs: Date.now() - startedAt,
      coverage: response.coverage,
      catchesUp,
      tools: response.tools,
      mcpServers: response.mcpServers,
      companions: companions.metadata,
      ...(response.excluded ? { excluded: response.excluded } : {}),
      binaryFiles: response.binaryFiles,
      noTextChanges: response.noTextChanges,
      ...(unreadable ? { unreadable } : {}),
      ...(unreadableFindings ? { unreadableFindings } : {}),
      ...(scopeNote ? { scopeNote } : {}),
    },
    options.reviewBlocking,
    extensions,
    isForkPull(pr, job.repo),
    { gaps, round },
  );
  await finishReviewCheck({
    job,
    github,
    reviewId,
    checkRunId,
    response,
    extensions,
    stored: input.stored,
    approvalHeld,
    log,
  });
}

/** The check conclusion of a posted round. */
async function finishReviewCheck(input: {
  job: JobRow;
  github: GitHubClient;
  reviewId: string;
  checkRunId: string | undefined;
  response: Awaited<ReturnType<typeof runReviewEngine>>;
  extensions: ExtensionReport;
  stored: ReturnType<typeof recordReviewRound>;
  approvalHeld: boolean | undefined;
  log: LogFn;
}): Promise<void> {
  const { job, github, reviewId, checkRunId, response, extensions } = input;
  const { stored, approvalHeld, log } = input;
  const { totalFindings, unreadable, unreadableFindings, gaps, round } = stored;
  if (unreadable) {
    await finishCheck(
      github,
      job,
      checkRunId,
      "failure",
      "Review failed.",
      listFindingsForReview(reviewId),
      log,
      `${UNREADABLE_ANSWER_SUMMARY}\n\n${SKIP_HINT}`,
    );
    return;
  }
  await resolveFailureNote(github, job, reviewId, log);
  const openFindings =
    totalFindings - stored.closedCount + standingExtensionFindings(extensions);
  const outcome = checkOutcome(
    openFindings,
    response.coverage ? coverageMissing(response.coverage) : 0,
    unreadableFindings ? unreadableNote(unreadableFindings) : undefined,
    earlierCoverageGaps(gaps, round).length
      ? coverageGapSummary(earlierCoverageGaps(gaps, round))
      : undefined,
  );
  await finishCheck(
    github,
    job,
    checkRunId,
    approvalHeld ? "neutral" : outcome.conclusion,
    outcome.title,
    listFindingsForReview(reviewId),
    log,
    outcome.summary,
  );
}

async function runReviewJobCore(
  job: JobRow,
  log: LogFn,
  client?: GitHubClient,
  ai?: AiProvider,
  signal?: AbortSignal,
): Promise<void> {
  const startedAt = Date.now();
  const connected = await connectReviewJob(job, log, client);
  if (!connected) return;
  const { github, existing, prNumber } = connected;
  const reviewJob = { ...job, pr_number: prNumber };
  const request = await loadReviewRequest(reviewJob, github, existing, log);
  if (!request) return;
  const { args, pr, headSha } = request;
  // A later spread wins: each step hands on the newest scope and base.
  const common = { job: reviewJob, github, log };
  const opened = await openReviewRound({
    ...common,
    ...request,
    existing,
  });
  const { smart, subject, reviewId, checkRunId, checkInProgress } = opened;
  const context = await readRoundContext({
    ...common,
    ...request,
    ...opened,
    subjectId: subject.id,
  });
  const diff = await collectReviewDiff({
    ...common,
    ...request,
    ...opened,
    ...context,
  });
  if (!diff) return;
  const { scope, publishFiles } = diff;
  if (diff.unreadDifference && args.sinceCommit) {
    await postUnreadDifference({
      ...common,
      reviewId,
      subject,
      headSha,
      since: args.sinceCommit,
      round: args.round ?? 1,
      reason: diff.unreadDifference,
      fork: isForkPull(pr, job.repo),
      checkRunId,
      startedAt,
    });
    return;
  }
  const scopeNote = await announceReview({
    ...common,
    ...diff,
    existing,
    args,
    smart,
    reviewId,
    checkRunId,
    checkInProgress,
  });
  const carry = await prepareCarryOver({
    ...common,
    ...context,
    ...diff,
    pr,
    priorReviews: request.priorReviews,
    signal,
  });
  const model = await runReviewModel({
    ...common,
    ...request,
    ...diff,
    subject,
    reviewId,
    checkRunId,
    extras: carry.extras,
    ai,
    signal,
  });
  if (!model) return;
  const stored = recordReviewRound({
    ...common,
    ...context,
    options: request.options,
    args,
    scope,
    headSha,
    subject,
    reviewId,
    publishFiles,
    carry,
    model,
  });
  await postReviewRound({
    ...common,
    pr,
    options: request.options,
    headSha,
    reviewId,
    checkRunId,
    publishFiles,
    catchesUp: carry.catchesUp,
    response: model.response,
    extensions: model.extensions,
    companions: context.companions,
    stored,
    scopeNote,
    startedAt,
  });
}

/** The pull request's files without the ones the exclude setting leaves
 * out. */
function readableFiles(repo: string, files: Json[], options: Options): Json[] {
  const settings = readConfig().repos?.[repo];
  return applyExclude(
    files,
    settings?.reviewExclude,
    () => {},
    excludeGlobsFor(settings?.reviewExcludeGlobs, options.reviewExcludeGlobs),
  ).kept;
}

/** The findings the last review with findings left open, and whether they
 * still block the pull request. */
function standingFindings(
  repo: string,
  prNumber: number,
): {
  standing: ReviewRow | undefined;
  openRows: FindingRow[];
  blocks: boolean;
} {
  const standing = latestFindingsReview(repo, prNumber);
  const openRows = standing
    ? listFindingsForReview(standing.id).filter((row) => row.state !== "closed")
    : [];
  const blocks =
    standing !== undefined &&
    (appReviewEvent(
      openRows,
      reviewBlockingFrom(
        resolveRepoSettings(readConfig(), repo).reviewBlocking.value,
      ),
    ) === "REQUEST_CHANGES" ||
      extensionsBlock(loadExtensionReport(standing.id)));
  return { standing, openRows, blocks };
}

/** The paths of the pull request a review is asked to read: not the files
 * the exclude setting leaves out, nor binary files. */
function reviewablePaths(
  repo: string,
  files: Json[],
  options: Options,
  response: { binaryFiles?: string[] },
): string[] {
  const binary = new Set(response.binaryFiles ?? []);
  return readableFiles(repo, files, options)
    .map((file) => String(file.filename ?? ""))
    .filter((path) => path && !binary.has(path));
}

/** The link a review that withholds its approval because something is not
 * covered gives to its pull request's page. The page offers one review of
 * the whole pull request when the repository reviews only what changed. */
function coveragePageLink(
  repo: string,
  prNumber: number | null,
  withheld: boolean,
): { url: string; button: boolean } | undefined {
  if (!withheld || prNumber === null) return undefined;
  const url = dashboardPrUrl(repo, prNumber);
  if (!url) return undefined;
  return { url, button: getRepo(repo)?.review_scope !== "whole-pr" };
}

/** An incremental round whose changes GitHub could not give: the commit is
 * gone, access was refused, or the answer is at the 300-file cap. Reviewing
 * the whole pull request instead would undo the scope the repository chose,
 * so the round reviews nothing, does not approve, says why, and the unread
 * changes go on the record until a whole-pr round. */
async function publishUnreadDifference(
  github: GitHubClient,
  job: JobRow,
  input: {
    reviewId: string;
    subjectId: string;
    headSha: string;
    since: string;
    round: number;
    reason: DifferenceReason;
    /** The pull request's head is in a fork, which by default is posted as
     * a comment, the same as a review that read its changes. */
    fork: boolean;
    checkRunId: string | undefined;
    startedAt: number;
    log: LogFn;
  },
): Promise<void> {
  const { reviewId, headSha, since, round, log } = input;
  // This round stores no findings. The ones an earlier round left open are
  // still open, and still block, so the review and the check name them.
  const {
    standing,
    openRows,
    blocks: stillBlocks,
  } = standingFindings(job.repo, job.pr_number!);
  const stillOpen = openRows.map((row) => ({
    finding: rowFinding(row),
    since:
      (row.first_seen_review_id
        ? getReview(row.first_seen_review_id)?.head_sha
        : standing?.head_sha) ?? undefined,
  }));
  const settings = resolveRepoSettings(readConfig(), job.repo);
  const gaps = nextCoverageGaps(getCoverageGaps(input.subjectId), {
    scope: "incremental",
    round,
    head: headSha,
    // No file list was read this round, so earlier unread files stay.
    read: [],
    unread: [],
    unreadableFindings: 0,
    guideRebuilt: false,
    companionChanged: false,
    difference: { since, reason: input.reason },
  });
  setCoverageGaps(input.subjectId, gaps);
  const earlier = gaps.filter((gap) => gap.round !== round);
  const comment = reviewPostsAsComment(readConfig(), job.repo, input.fork);
  const said = `The changes since ${since.slice(0, 7)} could not be read, because ${differenceReasonText(input.reason)}. This round reviewed nothing and does not approve. A review of the whole pull request reads them.`;
  const open =
    openRows.length === 0
      ? ""
      : `${openRows.length === 1 ? "1 finding" : `${openRows.length} findings`} from earlier rounds ${openRows.length === 1 ? "is" : "are"} still open${stillBlocks && !comment ? " and the request for changes stands" : ""}.`;
  const shown = metadataLinesFrom(settings.reviewMetadata.value);
  const listed = reviewBody(
    [],
    {
      jobId: job.id,
      model: "none",
      durationMs: Date.now() - input.startedAt,
      shown,
      gaps: coverageGapBlock(earlier, !comment),
      pageLink: coveragePageLink(job.repo, job.pr_number, !comment),
    },
    stillOpen,
  );
  const body = withReviewMarker(
    stillOpen.length === 0
      ? listed.replace(/^No actionable findings\./, said)
      : `${said} ${open}\n\n${listed}`,
    job.id,
    shown,
  );
  setReviewStatus(reviewId, "posting", { missing_files: 0 });
  const posted = await post(
    github,
    `repos/${job.repo}/pulls/${job.pr_number}/reviews`,
    { commit_id: headSha, body, event: "COMMENT", comments: [] },
  );
  setReviewStatus(reviewId, "posted", {
    posted_review_id: String(posted.id ?? ""),
    findings_count: 0,
    duration_ms: Date.now() - input.startedAt,
  });
  log("info", `posted review ${posted.id}`);
  await finishCheck(
    github,
    job,
    input.checkRunId,
    "neutral",
    "Review incomplete",
    openRows,
    log,
    [said, open, coverageGapSummary(gaps)].filter(Boolean).join(" "),
  );
}

export function registerReviewJobHandler(): void {
  registerHandler("review", {
    run(job, log, signal) {
      return runReviewJob(job, log, undefined, undefined, signal);
    },
    reconcile(job, log) {
      return resolveInstallationId(job.repo).then((installationId) => {
        if (installationId === undefined) {
          throw new Error(`no GitHub App installation stored for ${job.repo}`);
        }
        return reconcileReview(job, log, clientFor(installationId));
      });
    },
  });
}

/** `model` pins the review to one model, the way "Retry with the same
 * model" asks. Without it the job resolves the model from config when it
 * runs. */
export function enqueueManualReview(
  repo: string,
  prNumber: number,
  pin: { model?: string; full?: boolean } = {},
): { id: string; debounced: boolean } {
  return enqueue({
    type: "review",
    repo,
    prNumber,
    args: {
      trigger: "manual",
      ...(pin.model ? { model: pin.model } : {}),
      // One review of the whole pull request: the repository's scope
      // setting is not changed, so the next push is reviewed as before.
      ...(pin.full ? { full: true } : {}),
    },
  });
}

/** The round, scope and base of the next review after `last`. A job queued
 * without them works them out when it starts. */
export function roundArgs(
  repo: string,
  last: { head_sha: string | null; round: number } | undefined,
): { scope: string; sinceCommit?: string; round: number } {
  const setting = getRepo(repo)?.review_scope;
  const since =
    setting === "incremental" || setting === "smart"
      ? (last?.head_sha ?? undefined)
      : undefined;
  return {
    // `smart` is decided by the round itself, the first one included.
    scope: setting === "smart" ? "smart" : since ? "incremental" : "whole-pr",
    sinceCommit: since,
    round: last ? last.round + 1 : 1,
  };
}

/** After the bot withdrew a finding in a reply: when its latest review asked
 * for changes, the pull request is still on the commit that review read, no
 * blocking finding is left open, no extension asked for changes and no file
 * was left out of it, it approves that commit with a fixed text. No AI call.
 * Otherwise nothing: the next round decides (#144). Returns what it did, for the job log. */
/** A check run a review left open when its job ended without closing it,
 * completed as failed, the way a failed job completes it. Only an open run
 * is touched, so calling it twice writes once. */
export async function closeStaleCheck(
  client: GitHubClient,
  job: JobRow,
  review: ReviewRow,
  log: LogFn,
): Promise<boolean> {
  if (!review.check_run_id) return false;
  const run = await client.request<Json>(
    `repos/${job.repo}/check-runs/${review.check_run_id}`,
  );
  // Already closed, by an earlier start that stopped before it saved the
  // row: only the row is behind.
  if (String(run.status ?? "") === "completed") {
    setReviewStatus(review.id, "failed");
    return false;
  }
  await finishCheck(
    client,
    job,
    review.check_run_id,
    "failure",
    "Review job failed.",
    listFindingsForReview(review.id),
    log,
    `This commit was not reviewed. The server restarted before the review finished. See the dashboard: ${dashboardOrigin()}/activity/${job.id}\n\n${SKIP_HINT}`,
  );
  // finishCheck logs a failed update instead of throwing. The row is marked
  // only once GitHub shows the run completed, so a later start tries again.
  const after = await client.request<Json>(
    `repos/${job.repo}/check-runs/${review.check_run_id}`,
  );
  if (String(after.status ?? "") !== "completed") return false;
  setReviewStatus(review.id, "failed");
  return true;
}

export async function approveAfterWithdrawal(
  client: GitHubClient,
  repo: string,
  prNumber: number,
  withdrawnPath: string | null,
  log: LogFn,
  /** Who closed it, for a maintainer's dismiss. The bot's own withdrawal
   * leaves it out. */
  closedBy?: string,
  /** The startup sweep may call this on every start: skip when the App
   * already approved after its blocking review. A finding reopened and closed
   * again on purpose approves again, so the live paths leave this off. */
  onlyOnce = false,
): Promise<"approved" | "skipped"> {
  // In comment mode the bot never approves.
  if (reviewEventMode(readConfig(), repo) === "comment") return "skipped";
  const review = latestPostedReview(repo, prNumber);
  if (!review?.posted_review_id || !review.head_sha) return "skipped";
  const mode = reviewBlockingFrom(
    resolveRepoSettings(readConfig(), repo).reviewBlocking.value,
  );
  const findings = listFindingsForReview(review.id);
  if (appReviewEvent(findings, mode) !== "APPROVE") return "skipped";
  if (extensionsBlock(loadExtensionReport(review.id))) return "skipped";
  if (openBlockingFindings(repo, prNumber, mode).length > 0) {
    log("info", "not approved: a blocking finding is still open");
    return "skipped";
  }
  if ((review.missing_files ?? 0) > 0) {
    log("info", "not approved: the review did not receive every file");
    return "skipped";
  }
  if (prCoverageGaps(repo, prNumber).length > 0) {
    log(
      "info",
      "not approved: earlier rounds left part of the pull request unread",
    );
    return "skipped";
  }
  const reviews = await client.pages<Json>(
    `repos/${repo}/pulls/${prNumber}/reviews`,
  );
  const ours = reviews.find(
    (item) => String(item.id ?? "") === review.posted_review_id,
  );
  if (String(ours?.state ?? "") !== "CHANGES_REQUESTED") return "skipped";
  // That review also held a finding nobody could read: nothing closed it.
  if (UNREADABLE_NOTE.test(String(ours?.body ?? ""))) return "skipped";
  // Nor on a pull request from a fork, unless the repository chose
  // `auto-forks`. Only a pull request the App blocked can be approved here,
  // so the pull request is read only then.
  if (reviewEventMode(readConfig(), repo) !== "auto-forks") {
    const pull = await getPull(client, repo, prNumber);
    if (isForkPull(pull, repo)) return "skipped";
  }
  // A review keeps its own state after a later approval, so a second call
  // would approve again.
  const author = String((ours?.user as Json | undefined)?.login ?? "");
  const later = reviews.some(
    (item) =>
      String((item.user as Json | undefined)?.login ?? "") === author &&
      String(item.state ?? "") === "APPROVED" &&
      Number(item.id ?? 0) > Number(ours?.id ?? 0),
  );
  if (onlyOnce && later) return "skipped";
  const pull = await getPull(client, repo, prNumber);
  const head = pull.head?.sha ?? "";
  if (head !== review.head_sha) return "skipped";
  const where = withdrawnPath ? ` on \`${withdrawnPath}\`` : "";
  // A GitHub login is named as one, anything else (a dashboard password
  // sign-in) in plain words.
  const how = closedBy
    ? /^[A-Za-z0-9-]+$/.test(closedBy)
      ? `was closed by \`@${closedBy}\``
      : `was closed by ${closedBy}`
    : "was withdrawn";
  await post(client, `repos/${repo}/pulls/${prNumber}/reviews`, {
    commit_id: head,
    body: humanCopy(
      `The finding${where} ${how}, so no blocking finding is left open. Approving.`,
    ),
    event: "APPROVE",
  });
  const open = findings.filter((row) => row.state !== "closed");
  await finishCheck(
    client,
    {
      repo,
      pr_number: prNumber,
    } as JobRow,
    review.check_run_id ?? undefined,
    open.length === 0 ? "success" : "neutral",
    open.length === 0 ? "Review completed" : "Review findings",
    findings,
    log,
  );
  log("info", "approved: the withdrawn finding was the last blocking one");
  return "approved";
}
