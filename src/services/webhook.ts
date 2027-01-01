/** Webhook dispatch: installation bookkeeping and the skip/enqueue rules
 * for pull_request events. HTTP parsing and HMAC live in server/webhook/. */
import { audit } from "./audit.ts";
import { enqueue } from "./jobs.ts";
import {
  deactivateRepoByGithub,
  markRepoReturned,
  deactivateReposForInstallation,
  getRepo,
  setInstallationId,
} from "../store/repos.ts";
import { findFindingByPostedComment } from "../store/findings.ts";
import {
  countReplyRequests,
  createReplyRequestAndJob,
  findReplyRequest,
  findReplyByPostedComment,
} from "../store/replies.ts";
import { latestPostedReview } from "../store/reviews.ts";
import { getQueuedJob } from "../store/jobs.ts";
import {
  markInstallationRemoved,
  markInstallationSuspended,
  upsertInstallation,
} from "../store/installations.ts";
import { getWatchIssue } from "../store/watch.ts";
import type { RepoRow } from "../store/rows.ts";
import { canonicalRepoName } from "../util/repo_name.ts";
import { queuePush } from "./push_review.ts";
import { SKIP_JOB, WATCH_COMMENT_JOB } from "./job_types.ts";
import { isSha, isZeroSha } from "../util/sha.ts";
import {
  asBool,
  asNumber,
  asRecord,
  asString,
  isBot,
  labelNames,
  policyForRepo,
  pullRequestFacts,
} from "./review_gate.ts";
import { prReviewsOff, setPrReviewsOff } from "../store/subjects.ts";
import {
  carriesEarlierRequest,
  evaluatePolicy,
  isRequestCommand,
  dismissCommandOf,
  maySkip,
  skipCommandOf,
  type Association,
  type ReviewPolicy,
} from "./review_policy.ts";

export const REVIEW_DEBOUNCE_MS = 20_000;

/** Who may talk to commit watch on its issues: people with write access. */
const WRITE_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const PR_ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
]);

export type WebhookResult = {
  outcome: "enqueued" | "skipped" | "ignored" | "error";
  reason?: string;
  repo?: string;
  prNumber?: number;
  jobId?: string;
};

function appSlug(payload: Record<string, unknown>): string | undefined {
  return asString(asRecord(payload.installation)?.app_slug);
}

function hasAppMention(body: string, slug?: string): boolean {
  const candidates = [slug, "co-maintainer"].filter((value): value is string =>
    Boolean(value),
  );
  return candidates.some((candidate) => {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const suffix = candidate === "co-maintainer" ? "(?:-[a-z0-9-]+)?" : "";
    return new RegExp(`(^|[^\\w-])@${escaped}${suffix}(?![\\w-])`, "i").test(
      body,
    );
  });
}

type ReviewCandidate = {
  repo: string;
  prNumber: number;
  draft: boolean;
  bot: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  deliveryId: string;
  trigger: string;
  headSha?: string;
  maxDiffLines?: number;
  /** What the pull request payload said about its author and shape. Left out
   * when GitHub did not send it, and a rule that asks about it then skips. */
  association?: string;
  fork?: boolean;
  labels?: string[];
  targetBranch?: string;
  /** Set when a maintainer asked for this review by label or comment. The
   * reaction endpoint is where the App acknowledges it once the job starts. */
  request?: { reaction: string };
};

function skippedReview(input: ReviewCandidate, reason: string): WebhookResult {
  return {
    outcome: "skipped",
    reason,
    repo: input.repo,
    prNumber: input.prNumber,
  };
}

/** The repository's row, unless it is unknown or not active. */
function activeRepo(repo: string): RepoRow | undefined {
  const row = getRepo(repo);
  return row?.active === 1 ? row : undefined;
}

/** Turned off with skip-this-pr: no review. Each new commit gets a check run
 * that passes as skipped, so a required check does not block the merge. */
function reviewsOffSkip(input: ReviewCandidate): WebhookResult | undefined {
  const off = prReviewsOff(input.repo, input.prNumber);
  if (!off) return undefined;
  enqueue({
    type: SKIP_JOB,
    repo: input.repo,
    prNumber: input.prNumber,
    deliveryId: input.deliveryId,
    args: { command: "pr-off", by: off.by, headSha: input.headSha ?? null },
    // One job per commit, so each pushed commit gets its own skipped check.
    queueKey: `skip:${input.repo}:${input.prNumber}:pr-off:${input.headSha ?? ""}`,
  });
  return skippedReview(input, "Reviews are off for this pull request.");
}

function decideByPolicy(
  policy: ReviewPolicy,
  input: ReviewCandidate,
): ReturnType<typeof evaluatePolicy> {
  return evaluatePolicy(policy, {
    association: input.association,
    fork: input.fork,
    draft: input.draft,
    bot: input.bot,
    labels: input.labels,
    targetBranch: input.targetBranch,
    changedLines:
      input.changedFiles >= 0 ? input.additions + input.deletions : undefined,
  });
}

/** Why this pull request gets no review now, or undefined when it gets one. */
function skipReason(
  input: ReviewCandidate,
  row: RepoRow,
  policy: ReviewPolicy,
  decision: ReturnType<typeof evaluatePolicy>,
  earlier: ReturnType<typeof latestPostedReview>,
): string | undefined {
  if (decision.action === "skip") return decision.reason;
  if (decision.action === "on-request" && !input.request) {
    const asked =
      earlier !== undefined ||
      getQueuedJob(input.repo, input.prNumber) !== undefined;
    if (!carriesEarlierRequest(policy, asked)) return decision.reason;
  }
  if (!row.knowledge_built_at) return "no-knowledge-yet";
  if (input.changedFiles === 0) return "no-code-changes";
  if (
    input.maxDiffLines !== undefined &&
    input.additions + input.deletions > input.maxDiffLines
  ) {
    return "diff-too-large";
  }
  if (
    (input.trigger === "review" || input.trigger === "review-comment") &&
    input.headSha
  ) {
    if (earlier && earlier.head_sha === input.headSha) {
      return "nothing-new-since-last-round";
    }
  }
  if (
    policy.maxRounds !== undefined &&
    earlier &&
    earlier.round >= policy.maxRounds
  ) {
    return `Round limit reached: ${earlier.round} of ${policy.maxRounds} reviews.`;
  }
  return undefined;
}

function enqueueReview(input: ReviewCandidate): WebhookResult {
  // Round, scope and base are worked out when the job starts.
  const { id } = enqueue({
    type: "review",
    repo: input.repo,
    prNumber: input.prNumber,
    deliveryId: input.deliveryId,
    debounceMs: REVIEW_DEBOUNCE_MS,
    args: {
      trigger: input.trigger,
      requestReaction: input.request?.reaction,
    },
  });
  return {
    outcome: "enqueued",
    repo: input.repo,
    prNumber: input.prNumber,
    jobId: id,
  };
}

export function maybeEnqueueReview(input: ReviewCandidate): WebhookResult {
  const row = activeRepo(input.repo);
  if (!row) return skippedReview(input, "repo-not-active");
  const off = reviewsOffSkip(input);
  if (off) return off;
  const policy = policyForRepo(row);
  const decision = decideByPolicy(policy, input);
  const earlier = latestPostedReview(input.repo, input.prNumber);
  const reason = skipReason(input, row, policy, decision, earlier);
  return reason === undefined
    ? enqueueReview(input)
    : skippedReview(input, reason);
}

function applyInstallation(payload: Record<string, unknown>): WebhookResult {
  const installation = asRecord(payload.installation);
  const id = asNumber(installation?.id);
  if (id === undefined) return { outcome: "ignored" };
  const action = asString(payload.action);
  const account = asRecord(installation?.account);
  if (action === "created") {
    upsertInstallation({
      id,
      account_login: asString(account?.login) ?? "",
      account_type: asString(account?.type) ?? "User",
      permissions: installation?.permissions ?? {},
      events: Array.isArray(installation?.events)
        ? installation.events.map(String)
        : [],
    });
    // A reinstall: repositories GitHub removed with the old installation are
    // back under the new one, and stay off until someone resumes them.
    const listed = payload.repositories;
    if (Array.isArray(listed)) {
      for (const item of listed) {
        const fullName = asString(asRecord(item)?.full_name);
        if (fullName) repoCameBack(canonicalRepoName(fullName), id);
      }
    }
    return { outcome: "ignored", reason: "installation-created" };
  }
  if (action === "deleted") {
    markInstallationRemoved(id);
    deactivateReposForInstallation(id);
    return { outcome: "ignored", reason: "installation-deleted" };
  }
  if (action === "suspend") {
    markInstallationSuspended(id, true);
    return { outcome: "ignored", reason: "installation-suspended" };
  }
  if (action === "unsuspend") {
    markInstallationSuspended(id, false);
    return { outcome: "ignored", reason: "installation-unsuspended" };
  }
  return { outcome: "ignored" };
}

/** A repository in an installation again: it gets the installation id. One
 * GitHub had removed is marked as returned, stays off, and the return is in
 * the audit log once. */
function repoCameBack(fullName: string, installationId: number): void {
  setInstallationId(fullName, installationId);
  if (markRepoReturned(fullName)) {
    audit("repo", "A repository came back to the installation", {
      target: fullName,
      actor: "GitHub",
    });
  }
}

function applyInstallationRepositories(
  payload: Record<string, unknown>,
): WebhookResult {
  const action = asString(payload.action);
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (action === "added" && installationId !== undefined) {
    const added = payload.repositories_added;
    if (Array.isArray(added)) {
      for (const item of added) {
        const fullName = asString(asRecord(item)?.full_name);
        if (fullName) repoCameBack(canonicalRepoName(fullName), installationId);
      }
    }
    return { outcome: "ignored", reason: "repositories-added" };
  }
  if (action === "removed") {
    const removed = payload.repositories_removed;
    if (Array.isArray(removed)) {
      for (const item of removed) {
        const fullName = asString(asRecord(item)?.full_name);
        if (fullName) deactivateRepoByGithub(canonicalRepoName(fullName));
      }
    }
    return { outcome: "ignored", reason: "repositories-removed" };
  }
  return { outcome: "ignored", reason: "repositories-added" };
}

function pullRequestEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
  maxDiffLines?: number,
): WebhookResult {
  const action = asString(payload.action) ?? "";
  const pr = asRecord(payload.pull_request);
  const repo = asString(asRecord(payload.repository)?.full_name);
  const prNumber = asNumber(pr?.number) ?? asNumber(payload.number);
  const labeled = action === "labeled";
  if (
    (!PR_ACTIONS.has(action) && !labeled) ||
    !repo ||
    prNumber === undefined
  ) {
    return { outcome: "ignored", repo, prNumber };
  }
  // A label only means something when it is the repository's request label.
  // Adding it already takes triage rights, so no further check is made.
  if (labeled) {
    const row = getRepo(repo);
    const added = asString(asRecord(payload.label)?.name);
    if (
      !row ||
      !added ||
      added.toLowerCase() !== policyForRepo(row).requestLabel.toLowerCase()
    ) {
      return { outcome: "ignored", repo, prNumber };
    }
  }
  const user = asRecord(pr?.user);
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  return maybeEnqueueReview({
    repo,
    prNumber,
    draft: asBool(pr?.draft),
    bot: isBot(user),
    additions: asNumber(pr?.additions) ?? 0,
    deletions: asNumber(pr?.deletions) ?? 0,
    changedFiles: asNumber(pr?.changed_files) ?? -1,
    deliveryId,
    trigger: labeled ? "request-label" : action,
    headSha: asString(asRecord(pr?.head)?.sha),
    maxDiffLines,
    ...pullRequestFacts(pr, repo),
    request: labeled
      ? { reaction: `repos/${repo}/issues/${prNumber}/reactions` }
      : undefined,
  });
}

function reviewWakeEvent(
  event: string,
  payload: Record<string, unknown>,
  deliveryId: string,
  maxDiffLines?: number,
): WebhookResult {
  const action = asString(payload.action) ?? "";
  const allowed =
    event === "pull_request_review"
      ? action === "submitted"
      : action === "created";
  const pr = asRecord(payload.pull_request);
  const repo = asString(asRecord(payload.repository)?.full_name);
  const prNumber = asNumber(pr?.number);
  if (!allowed || !repo || prNumber === undefined) {
    return { outcome: "ignored", repo, prNumber };
  }
  const actor = asRecord(
    event === "pull_request_review"
      ? asRecord(payload.review)?.user
      : asRecord(payload.comment)?.user,
  );
  if (isBot(actor)) {
    return {
      outcome: "skipped",
      reason: "own-comment",
      repo,
      prNumber,
    };
  }
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  return maybeEnqueueReview({
    repo,
    prNumber,
    draft: asBool(pr?.draft),
    bot: false,
    additions: asNumber(pr?.additions) ?? 0,
    deletions: asNumber(pr?.deletions) ?? 0,
    changedFiles: asNumber(pr?.changed_files) ?? -1,
    deliveryId,
    trigger: event === "pull_request_review" ? "review" : "review-comment",
    headSha: asString(asRecord(pr?.head)?.sha),
    maxDiffLines,
    ...pullRequestFacts(pr, repo),
  });
}

function replyTarget(
  repo: string,
  prNumber: number,
  parentCommentId: string,
): string | undefined {
  if (findFindingByPostedComment(repo, prNumber, parentCommentId)) {
    return parentCommentId;
  }
  return (
    findReplyByPostedComment(repo, prNumber, parentCommentId)
      ?.target_comment_id ?? undefined
  );
}

function enqueueReply(
  payload: Record<string, unknown>,
  deliveryId: string,
  sourceKind: "review_comment" | "issue_comment",
  sourceCommentId: string,
  repo: string,
  prNumber: number,
  sourceBody: string,
  sourceAuthor: string | undefined,
  targetCommentId?: string,
  sourcePath?: string,
  sourceLine?: number,
  sourceCommitId?: string,
  mayClose = false,
): WebhookResult {
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  const row = getRepo(repo);
  if (!row || row.active !== 1) {
    return {
      outcome: "skipped",
      reason: "repo-not-active",
      repo,
      prNumber,
    };
  }
  const result = createReplyRequestAndJob({
    repo,
    prNumber,
    sourceKind,
    sourceCommentId,
    targetCommentId,
    sourceBody: sourceBody.slice(0, 20_000),
    sourceAuthor,
    sourcePath,
    sourceLine,
    sourceCommitId,
    mayClose,
    deliveryId,
  });
  if (!result.created) {
    return {
      outcome: "skipped",
      reason: "duplicate-reply",
      repo,
      prNumber,
      jobId: result.request.job_id ?? undefined,
    };
  }
  return {
    outcome: "enqueued",
    repo,
    prNumber,
    jobId: result.request.job_id ?? undefined,
  };
}

const HOUR_MS = 60 * 60 * 1000;

/** Why a mention or a thread reply gets no answer. Each answer spends the
 * repository owner's model key, so not everyone gets one, and only so many an
 * hour. */
function answerRefusal(
  policy: ReviewPolicy,
  repo: string,
  prNumber: number,
  author: string | undefined,
  allowed: boolean,
): "not-a-requester" | "mention-limit" | undefined {
  if (!allowed) return "not-a-requester";
  const since = new Date(Date.now() - HOUR_MS).toISOString();
  const answered = countReplyRequests(repo, prNumber, author, since);
  return answered.byPersonOnPr >= policy.mentionLimitPerPersonPerPr ||
    answered.inRepo >= policy.mentionLimitPerRepo
    ? "mention-limit"
    : undefined;
}

/** The fields of a `pull_request_review_comment` payload. */
type ReviewCommentFields = {
  action: string;
  repo: string | undefined;
  prNumber: number | undefined;
  comment: Record<string, unknown> | undefined;
  pr: Record<string, unknown> | undefined;
  author: Record<string, unknown> | undefined;
};

/** A person's new review comment. */
type ReviewComment = ReviewCommentFields & {
  repo: string;
  prNumber: number;
};

/** A review comment written as a reply in a thread. */
type ThreadComment = ReviewComment & { sourceId: string; parentId: string };

function readReviewComment(
  payload: Record<string, unknown>,
): ReviewCommentFields {
  const comment = asRecord(payload.comment);
  const pr = asRecord(payload.pull_request);
  return {
    action: asString(payload.action) ?? "",
    repo: asString(asRecord(payload.repository)?.full_name),
    prNumber: asNumber(pr?.number),
    comment,
    pr,
    author: asRecord(comment?.user),
  };
}

/** The comment, or the result for one that goes no further. */
function reviewCommentExit(
  fields: ReviewCommentFields,
): { comment: ReviewComment } | { result: WebhookResult } {
  const { action, repo, prNumber, author } = fields;
  if (action !== "created" || !repo || prNumber === undefined) {
    return { result: { outcome: "ignored", repo, prNumber } };
  }
  if (isBot(author)) {
    return {
      result: {
        outcome: "skipped",
        reason: "own-comment",
        repo,
        prNumber,
      },
    };
  }
  return { comment: { ...fields, repo, prNumber } };
}

/** The comment with its own id and its thread's, when it has both. */
function threadComment(read: ReviewComment): ThreadComment | undefined {
  const sourceId = read.comment?.id;
  const parentId = read.comment?.in_reply_to_id;
  if (
    (typeof sourceId !== "number" && typeof sourceId !== "string") ||
    (typeof parentId !== "number" && typeof parentId !== "string")
  ) {
    return undefined;
  }
  return { ...read, sourceId: String(sourceId), parentId: String(parentId) };
}

/** A maintainer closes the finding this thread is about. The model is not
 * asked: the owner has the last word. Undefined when the comment is no dismiss
 * command or the repository is not active. */
function dismissFromThread(
  payload: Record<string, unknown>,
  deliveryId: string,
  thread: ThreadComment,
): WebhookResult | undefined {
  const { repo, prNumber, comment, author, sourceId, parentId } = thread;
  const dismissReason = dismissCommandOf(asString(comment?.body) ?? "");
  const row = dismissReason === undefined ? undefined : getRepo(repo);
  if (dismissReason === undefined || row?.active !== 1) return undefined;
  const commenter = asString(comment?.author_association) ?? "NONE";
  if (!maySkip(policyForRepo(row), commenter)) {
    return {
      outcome: "skipped",
      reason: `Not allowed to dismiss: ${commenter} is not the owner or one of ${(policyForRepo(row).skippers ?? []).join(", ") || "nobody else"}.`,
      repo,
      prNumber,
    };
  }
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  const { id } = enqueue({
    type: SKIP_JOB,
    repo,
    prNumber,
    deliveryId,
    args: {
      command: "dismiss",
      by: asString(author?.login) ?? null,
      targetCommentId: parentId,
      reason: dismissReason,
    },
    queueKey: `skip:${repo}:${prNumber}:${sourceId}`,
  });
  return { outcome: "enqueued", repo, prNumber, jobId: id };
}

/** Whether the commenter may close the finding, and why they get no answer.
 * The same people who may dismiss may close a finding by asking in its
 * thread. */
function threadAccess(
  thread: ThreadComment,
): { mayClose: boolean } | { result: WebhookResult } {
  const { repo, prNumber, comment, pr, author, sourceId } = thread;
  const policyRow = getRepo(repo);
  const policy = policyRow && policyForRepo(policyRow);
  const commenter = asString(comment?.author_association) ?? "NONE";
  const login = asString(author?.login);
  const mayClose = policy !== undefined && maySkip(policy, commenter);
  // As for a mention, a redelivery and an inactive repository are left to
  // enqueueReply.
  if (
    policy &&
    policyRow.active === 1 &&
    !findReplyRequest(repo, "review_comment", sourceId)
  ) {
    // The pull request's author can always discuss findings on it.
    const allowed =
      mayClose ||
      policy.requesters.includes(commenter as Association) ||
      (login !== undefined && login === asString(asRecord(pr?.user)?.login));
    const reason = answerRefusal(policy, repo, prNumber, login, allowed);
    if (reason) {
      return { result: { outcome: "skipped", reason, repo, prNumber } };
    }
  }
  return { mayClose };
}

/** A reply in the thread of a finding. Undefined when the thread is not one. */
function replyInThread(
  payload: Record<string, unknown>,
  deliveryId: string,
  thread: ThreadComment,
): WebhookResult | undefined {
  const { repo, prNumber, comment, author, sourceId, parentId } = thread;
  const target = replyTarget(repo, prNumber, parentId);
  if (!target) return undefined;
  const access = threadAccess(thread);
  if ("result" in access) return access.result;
  return enqueueReply(
    payload,
    deliveryId,
    "review_comment",
    sourceId,
    repo,
    prNumber,
    asString(comment?.body) ?? "",
    asString(author?.login),
    target,
    asString(comment?.path),
    asNumber(comment?.line) ?? asNumber(comment?.original_line),
    asString(comment?.commit_id),
    access.mayClose,
  );
}

function reviewCommentEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
  maxDiffLines?: number,
): WebhookResult {
  const exit = reviewCommentExit(readReviewComment(payload));
  if ("result" in exit) return exit.result;
  const thread = threadComment(exit.comment);
  if (thread) {
    const done =
      dismissFromThread(payload, deliveryId, thread) ??
      replyInThread(payload, deliveryId, thread);
    if (done) return done;
  }
  return reviewWakeEvent(
    "pull_request_review_comment",
    payload,
    deliveryId,
    maxDiffLines,
  );
}

/** A person's new comment on a pull request. */
type IssueComment = {
  repo: string;
  prNumber: number;
  sourceId: string;
  body: string;
  association: string;
  author: string | undefined;
  issue: Record<string, unknown> | undefined;
};

/** The comment of the payload, or the result for one that is not answered. */
function readIssueComment(
  payload: Record<string, unknown>,
): { comment: IssueComment } | { result: WebhookResult } {
  const action = asString(payload.action) ?? "";
  const issue = asRecord(payload.issue);
  const comment = asRecord(payload.comment);
  const repo = asString(asRecord(payload.repository)?.full_name);
  const prNumber = asNumber(issue?.number);
  const sourceId = comment?.id;
  const author = asRecord(comment?.user);
  if (
    action !== "created" ||
    !repo ||
    prNumber === undefined ||
    !asRecord(issue?.pull_request) ||
    (typeof sourceId !== "number" && typeof sourceId !== "string")
  ) {
    return { result: { outcome: "ignored", repo, prNumber } };
  }
  if (isBot(author)) {
    return {
      result: {
        outcome: "skipped",
        reason: "own-comment",
        repo,
        prNumber,
      },
    };
  }
  return {
    comment: {
      repo,
      prNumber,
      sourceId: String(sourceId),
      body: asString(comment?.body) ?? "",
      association: asString(comment?.author_association) ?? "NONE",
      author: asString(author?.login),
      issue,
    },
  };
}

/** A skip or request command on an active repository. Undefined when the
 * comment is neither. */
function issueCommentCommand(
  payload: Record<string, unknown>,
  deliveryId: string,
  comment: IssueComment,
  row: RepoRow,
): WebhookResult | undefined {
  const policy = policyForRepo(row);
  const skip = skipCommandOf(comment.body);
  if (skip) {
    return skipFromComment(payload, deliveryId, comment, policy, skip);
  }
  if (isRequestCommand(comment.body, policy.requestCommand)) {
    return requestFromComment(payload, deliveryId, comment, policy);
  }
  return undefined;
}

function skipFromComment(
  payload: Record<string, unknown>,
  deliveryId: string,
  comment: IssueComment,
  policy: ReviewPolicy,
  command: NonNullable<ReturnType<typeof skipCommandOf>>,
): WebhookResult {
  const { repo, prNumber, sourceId, association, author } = comment;
  // Anyone else is ignored without a reply or a reaction.
  if (!maySkip(policy, association)) {
    return {
      outcome: "skipped",
      reason: `Not allowed to skip: ${association} is not the owner or one of ${(policy.skippers ?? []).join(", ") || "nobody else"}.`,
      repo,
      prNumber,
    };
  }
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  const { id } = enqueue({
    type: SKIP_JOB,
    repo,
    prNumber,
    deliveryId,
    args: { command, by: author ?? null },
    queueKey: `skip:${repo}:${prNumber}:${sourceId}`,
  });
  return { outcome: "enqueued", repo, prNumber, jobId: id };
}

function requestFromComment(
  payload: Record<string, unknown>,
  deliveryId: string,
  comment: IssueComment,
  policy: ReviewPolicy,
): WebhookResult {
  const { repo, prNumber, sourceId, association, author, issue } = comment;
  if (!policy.requesters.includes(association as Association)) {
    return {
      outcome: "skipped",
      reason: `Not allowed to request a review: ${association} is not one of ${policy.requesters.join(", ")}.`,
      repo,
      prNumber,
    };
  }
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  // On a pull request turned off with skip-this-pr, the request turns
  // reviews back on. The policy then decides as for any request.
  if (prReviewsOff(repo, prNumber)) {
    setPrReviewsOff(repo, prNumber, null);
    enqueue({
      type: SKIP_JOB,
      repo,
      prNumber,
      deliveryId,
      args: { command: "reviews-on", by: author ?? null },
      queueKey: `skip:${repo}:${prNumber}:${sourceId}`,
    });
  }
  // An issue payload carries no head, base or diff size, so rules about
  // the fork, the target branch and the size do not match here.
  return maybeEnqueueReview({
    repo,
    prNumber,
    draft: asBool(issue?.draft),
    bot: isBot(asRecord(issue?.user)),
    additions: 0,
    deletions: 0,
    changedFiles: -1,
    deliveryId,
    trigger: "request-comment",
    association: asString(issue?.author_association),
    labels: labelNames(issue?.labels),
    request: {
      reaction: `repos/${repo}/issues/comments/${sourceId}/reactions`,
    },
  });
}

/** Why a comment gets no reply job: no mention of the app, or a mention the
 * policy refuses. Undefined when the reply is to be queued. */
function mentionRefusal(
  payload: Record<string, unknown>,
  comment: IssueComment,
  row: RepoRow | undefined,
): WebhookResult | undefined {
  const { repo, prNumber, sourceId, body, association, author } = comment;
  if (!hasAppMention(body, appSlug(payload))) {
    return {
      outcome: "ignored",
      reason: "no-app-mention",
      repo,
      prNumber,
    };
  }
  // A redelivered mention was already counted, so it is left to the duplicate
  // check of enqueueReply. So is a repository that is not active.
  if (row?.active === 1 && !findReplyRequest(repo, "issue_comment", sourceId)) {
    const policy = policyForRepo(row);
    const reason = answerRefusal(
      policy,
      repo,
      prNumber,
      author,
      policy.requesters.includes(association as Association),
    );
    if (reason) return { outcome: "skipped", reason, repo, prNumber };
  }
  return undefined;
}

function issueCommentEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
): WebhookResult {
  const read = readIssueComment(payload);
  if ("result" in read) return read.result;
  const { comment } = read;
  const row = getRepo(comment.repo);
  if (row?.active === 1) {
    const done = issueCommentCommand(payload, deliveryId, comment, row);
    if (done) return done;
  }
  return (
    mentionRefusal(payload, comment, row) ??
    enqueueReply(
      payload,
      deliveryId,
      "issue_comment",
      comment.sourceId,
      comment.repo,
      comment.prNumber,
      comment.body,
      comment.author,
    )
  );
}

/** Commit watch through the App: a push to the repository's default branch.
 * Any other branch, a deleted branch and a tag are ignored. */
function pushEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
): WebhookResult {
  const repository = asRecord(payload.repository);
  const repo = asString(repository?.full_name);
  const ref = asString(payload.ref) ?? "";
  const before = asString(payload.before) ?? "";
  const after = asString(payload.after) ?? "";
  const defaultBranch = asString(repository?.default_branch);
  if (!repo || !defaultBranch || ref !== `refs/heads/${defaultBranch}`) {
    return { outcome: "ignored", reason: "not-default-branch", repo };
  }
  if (asBool(payload.deleted) || !isSha(after) || isZeroSha(after)) {
    return { outcome: "ignored", reason: "branch-deleted", repo };
  }
  if (!isSha(before)) return { outcome: "ignored", repo };
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  const outcome = queuePush({
    repo,
    before,
    after,
    ref,
    source: "app",
    deliveryId,
  });
  switch (outcome.kind) {
    case "enqueued":
    case "attached":
      return { outcome: "enqueued", repo, jobId: outcome.jobId };
    case "no_changes":
      return { outcome: "skipped", reason: "no-changes", repo };
    case "extend":
      // Only a CI diff can need a wider range, and this push has none.
      return { outcome: "skipped", reason: "range-extend", repo };
    case "skipped":
      return { outcome: "skipped", reason: outcome.reason, repo };
  }
}

/** A comment on an issue commit watch opened. Only someone with write access
 * is listened to, and the comment job decides whether it was meant for us. */
function watchIssueCommentEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
): WebhookResult {
  const issue = asRecord(payload.issue);
  const comment = asRecord(payload.comment);
  const repo = asString(asRecord(payload.repository)?.full_name);
  const number = asNumber(issue?.number);
  const commentId = comment?.id;
  if (
    asString(payload.action) !== "created" ||
    !repo ||
    number === undefined ||
    (typeof commentId !== "number" && typeof commentId !== "string")
  ) {
    return { outcome: "ignored", repo };
  }
  if (!getWatchIssue(repo, number)) {
    return { outcome: "ignored", reason: "not-a-watch-issue", repo };
  }
  const author = asRecord(comment?.user);
  if (isBot(author)) {
    return { outcome: "skipped", reason: "own-comment", repo };
  }
  const association = asString(comment?.author_association) ?? "NONE";
  if (!WRITE_ASSOCIATIONS.has(association)) {
    return {
      outcome: "skipped",
      reason: `no-write-access: ${association}`,
      repo,
    };
  }
  const row = getRepo(repo);
  if (!row || row.active !== 1) {
    return { outcome: "skipped", reason: "repo-not-active", repo };
  }
  const installationId = asNumber(asRecord(payload.installation)?.id);
  if (installationId !== undefined) setInstallationId(repo, installationId);
  const { id } = enqueue({
    type: WATCH_COMMENT_JOB,
    repo,
    deliveryId,
    queueKey: `watch-comment:${repo}:${String(commentId)}`,
    args: {
      issueNumber: number,
      commentId: String(commentId),
      author: asString(author?.login) ?? null,
      body: (asString(comment?.body) ?? "").slice(0, 20_000),
    },
  });
  return { outcome: "enqueued", repo, jobId: id };
}

export function dispatchGithubEvent(
  event: string,
  payload: Record<string, unknown>,
  deliveryId: string,
  maxDiffLines?: number,
): WebhookResult {
  if (event === "installation") return applyInstallation(payload);
  if (event === "push") return pushEvent(payload, deliveryId);
  if (
    event === "issue_comment" &&
    !asRecord(asRecord(payload.issue)?.pull_request)
  ) {
    return watchIssueCommentEvent(payload, deliveryId);
  }
  if (event === "installation_repositories") {
    return applyInstallationRepositories(payload);
  }
  if (event === "pull_request") {
    return pullRequestEvent(payload, deliveryId, maxDiffLines);
  }
  if (event === "pull_request_review_comment") {
    return reviewCommentEvent(payload, deliveryId, maxDiffLines);
  }
  if (event === "pull_request_review") {
    return reviewWakeEvent(event, payload, deliveryId, maxDiffLines);
  }
  if (event === "issue_comment") return issueCommentEvent(payload, deliveryId);
  return { outcome: "ignored" };
}
