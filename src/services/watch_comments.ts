import { UNTRUSTED_DATA_NOTE } from "../ai/untrusted.ts";
/** Comments on commit watch issues.
 *
 * The webhook already checked that the issue is ours and that the author has
 * write access. The low model then decides whether the comment is meant for
 * co-maintainer at all ("@asd can you take a look" is not) and whether it is
 * a question, a request to ignore the finding, or information. A question
 * gets an answer from the high model, in the comment's language. Ignore and
 * information get a short "noted" and wait for the next sync, which puts the
 * note in the detailed review guide and, for ignore, stops reporting the
 * finding. */
import { reasoningFields } from "../ai/reasoning.ts";
import { createAiProvider } from "../ai/provider.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import {
  completeWithMermaidTools,
  type StoppedLoopError,
} from "../ai/mermaid_loop.ts";
import { mermaidToolFields } from "../review/diagram.ts";
import { loadGuides } from "../review/guides.ts";
import { getEnv } from "../util/runtime.ts";
import { breakMentions } from "../util/mentions.ts";
import { hasWriteAccess } from "../github/write_access.ts";
import {
  getWatchIssue,
  insertWatchNote,
  type WatchIssueRow,
} from "../store/watch.ts";
import { registerHandler, type LogFn } from "./jobs.ts";
import { recordAiCost } from "./setup.ts";
import {
  aiFor,
  clientFor,
  resolveInstallationId,
  reviewOptions,
} from "./review.ts";
import { humanCopy } from "./review_text.ts";
import {
  commentOnIssue,
  excerpt,
  fileAt,
  NOTED_REPLY,
} from "./watch_issues.ts";
import type { AiProvider, AiResponse, Json, Options } from "../types.ts";
import type { JobRow } from "../store/rows.ts";
import { WATCH_COMMENT_JOB } from "./job_types.ts";

/** What the model is told when it answers a maintainer's question about an
 * issue the bot opened: its role, that the issue and the code are data, and
 * the review guide. */
export function watchAnswerSystem(guide: string): string {
  return `You are co-maintainer, the code reviewer that opened this issue. Answer the maintainer's question about the problem in plain prose. Write the answer in the same language as the question. ${UNTRUSTED_DATA_NOTE}

REVIEW GUIDE:
${guide.slice(0, 20_000)}`;
}

export type CommentKind = "question" | "ignore" | "info";

export type Classification = { forUs: boolean; kind: CommentKind | "other" };

function replyMarker(commentId: string): string {
  return `<!-- co-maintainer:watch-reply ${commentId} -->`;
}

function lowAiFor(options: Options): AiProvider {
  if (getEnv("CM_FAKE_AI") === "1") return new FakeAiProvider();
  const provider = createAiProvider(options, options.lowModel ?? "");
  if (!provider) throw new Error("commit watch comments need an AI provider");
  return provider;
}

/** Reads the classifier's answer. Anything unreadable is "not for us", so a
 * broken answer never makes co-maintainer speak. */
export function parseClassification(text: string): Classification {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return { forUs: false, kind: "other" };
  try {
    const value = JSON.parse(match[0]) as { forUs?: unknown; kind?: unknown };
    const kind =
      value.kind === "question" ||
      value.kind === "ignore" ||
      value.kind === "info"
        ? value.kind
        : "other";
    return { forUs: value.forUs === true, kind };
  } catch {
    return { forUs: false, kind: "other" };
  }
}

function classifyPrompt(
  issueTitle: string,
  issueBody: string,
  comment: string,
): string {
  return `An issue was opened by co-maintainer, an automated code reviewer, for a
problem its review found on the default branch. A maintainer commented on it.

Decide two things and answer with one JSON object and nothing else:
{"forUs": true|false, "kind": "question"|"ignore"|"info"|"other"}

forUs: true only when the comment speaks to co-maintainer (or to the bot, or
to whoever opened the issue). A comment that addresses another person, for
example "@asd can you take a look", is false.
kind:
- "question": asks co-maintainer something about the problem.
- "ignore": says the finding is not a problem, is intended, or should be
  ignored from now on.
- "info": tells co-maintainer something it should know for later reviews.
- "other": anything else.

ISSUE TITLE: ${issueTitle}
ISSUE:
${issueBody.slice(0, 4000)}

COMMENT:
${comment.slice(0, 6000)}`;
}

async function alreadyAnswered(
  client: ReturnType<typeof clientFor>,
  repo: string,
  issueNumber: number,
  commentId: string,
): Promise<boolean> {
  try {
    const comments = await client.pages<Json>(
      `repos/${repo}/issues/${issueNumber}/comments`,
      300,
    );
    const marker = replyMarker(commentId);
    return comments.some((comment) =>
      String(comment.body ?? "").includes(marker),
    );
  } catch {
    return false;
  }
}

type CommentArgs = {
  issueNumber: number;
  commentId: string;
  author: string | null;
  body: string;
};

type CommentJob = {
  repo: string;
  args: CommentArgs;
  issue: WatchIssueRow;
  client: ReturnType<typeof clientFor>;
};

/** The comment and the issue it is on, or undefined when the issue is no
 * longer tracked. */
async function readCommentJob(
  job: JobRow,
  log: LogFn,
): Promise<CommentJob | undefined> {
  const args = JSON.parse(job.args) as CommentArgs;
  const issue = getWatchIssue(job.repo, args.issueNumber);
  if (!issue) {
    log("info", "the issue is no longer tracked");
    return undefined;
  }
  const installationId = await resolveInstallationId(job.repo);
  if (installationId === undefined) {
    throw new Error("no GitHub App installation covers this repository");
  }
  return {
    repo: job.repo,
    args,
    issue,
    client: clientFor(installationId),
  };
}

/** True when the author cannot write to the repository or the comment
 * already has its reply. */
async function skipsComment(
  { repo, args, client }: CommentJob,
  log: LogFn,
): Promise<boolean> {
  if (!(await hasWriteAccess(client, repo, args.author))) {
    log("info", `${args.author ?? "the commenter"} has no write access`);
    return true;
  }
  if (await alreadyAnswered(client, repo, args.issueNumber, args.commentId)) {
    log("info", "this comment was already answered");
    return true;
  }
  return false;
}

async function recordCommentCost(
  repo: string,
  response: AiResponse,
): Promise<void> {
  await recordAiCost(repo, "watch_comment", response);
}

async function classifyComment(
  { repo, args, issue }: CommentJob,
  options: Options,
  log: LogFn,
): Promise<Classification> {
  const classified = await lowAiFor(options).complete({
    job: "watch_comment_classify",
    prompt: classifyPrompt(issue.title, issue.body_md, args.body),
    maxTokens: 200,
  });
  await recordCommentCost(repo, classified);
  const decision = parseClassification(classified.text);
  log(
    "info",
    `comment classified: forUs=${decision.forUs} kind=${decision.kind}`,
  );
  return decision;
}

/** Posts `text` on the issue with the marker that says this comment has its
 * reply. */
async function replyOnIssue(
  { repo, args, client }: CommentJob,
  text: string,
): Promise<void> {
  await commentOnIssue(
    client,
    repo,
    args.issueNumber,
    `${text}\n\n${replyMarker(args.commentId)}`,
  );
}

/** Keeps an ignore or info comment for the next sync and says so. */
async function noteComment(
  comment: CommentJob,
  kind: "ignore" | "info",
): Promise<void> {
  const { repo, args } = comment;
  insertWatchNote({
    repo,
    issueNumber: args.issueNumber,
    commentId: args.commentId,
    author: args.author,
    kind,
    body: args.body,
  });
  await replyOnIssue(comment, NOTED_REPLY);
}

function stopped(
  signal: AbortSignal | undefined,
  log: LogFn,
  when: "asking the AI" | "posting the answer",
): boolean {
  if (!signal?.aborted) return false;
  log("info", `stopped before ${when}, nothing was posted`);
  return true;
}

type AnswerContext = { guide: string; code: string };

/** The review guide and the code the finding is about. */
async function answerContext({
  repo,
  issue,
  client,
}: CommentJob): Promise<AnswerContext> {
  const guides = await loadGuides(repo);
  const content = issue.path
    ? await fileAt(client, repo, issue.path, "")
    : undefined;
  const code =
    content && issue.path
      ? `${issue.path}:\n${excerpt(content, issue.line_from ?? 1, issue.line_to ?? issue.line_from ?? 1)}`
      : "The file is not available.";
  return { guide: guides.shortGuide || guides.skill || "", code };
}

/** Asks the high model, posts its answer, and records what the calls cost. */
async function answerQuestion(
  comment: CommentJob,
  options: Options,
  context: AnswerContext,
  log: LogFn,
  signal?: AbortSignal,
): Promise<void> {
  const { repo, args, issue } = comment;
  const answer = await completeWithMermaidTools(
    aiFor(options),
    {
      job: "watch_comment_answer",
      ...reasoningFields(),
      maxTokens: 6000,
      ...mermaidToolFields(options),
      system: watchAnswerSystem(context.guide),
      prompt: `ISSUE #${args.issueNumber}: ${issue.title}
${issue.body_md.slice(0, 6000)}

CURRENT CODE:
${context.code.slice(0, 20_000)}

QUESTION from ${args.author ?? "a maintainer"}:
${args.body.slice(0, 6000)}`,
    },
    5,
    [],
    undefined,
    { signal },
  ).catch(async (error: unknown) => {
    // A Stop between tool rounds still records the calls already made.
    const partial = (error as StoppedLoopError).partial;
    if (partial) await recordCommentCost(repo, partial);
    throw error;
  });
  await recordCommentCost(repo, answer);
  const text = breakMentions(humanCopy(answer.text).trim());
  if (!text) throw new Error("the AI returned an empty answer");
  if (stopped(signal, log, "posting the answer")) return;
  await replyOnIssue(comment, text);
}

async function runWatchComment(
  job: JobRow,
  log: LogFn,
  signal?: AbortSignal,
): Promise<void> {
  const comment = await readCommentJob(job, log);
  if (!comment || (await skipsComment(comment, log))) return;
  const options = reviewOptions(job.repo, 0);
  const decision = await classifyComment(comment, options, log);
  if (!decision.forUs || decision.kind === "other") return;
  if (decision.kind !== "question") {
    await noteComment(comment, decision.kind);
    return;
  }
  // A Stop before the answer is asked for: no AI call is made.
  if (stopped(signal, log, "asking the AI")) return;
  const context = await answerContext(comment);
  await answerQuestion(comment, options, context, log, signal);
}

export function registerWatchCommentHandler(): void {
  registerHandler(WATCH_COMMENT_JOB, { run: runWatchComment });
}
