import { maskSecrets } from "../util/redact.ts";
import { diffLimitsFrom } from "./diff_plan.ts";
import { reasoningFields } from "../ai/reasoning.ts";
import { clampToolRounds } from "./tool_rounds.ts";
import { createAiProvider } from "../ai/provider.ts";
import { countMasks, secretsMaskedWarning } from "../ai/mask_secrets.ts";
import { CliError, EXIT_USAGE } from "../errors.ts";
import {
  completeWithMermaidTools,
  type StoppedLoopError,
  type ToolHandler,
} from "../ai/mermaid_loop.ts";
import { loadGuides } from "../review/guides.ts";
import type { AnswerFailure } from "../review/failed_answer.ts";
import type { ReferenceContext } from "../review/references.ts";
import { notInitializedError } from "../review/not_initialized.ts";
import type { Revision } from "../review/revision.ts";
import { computeScope } from "./scope.ts";
import {
  codegraphState,
  mcpAllowedForPull,
  prepareReviewTools,
  type ReviewTools,
  type ReviewToolSource,
} from "./review_tools.ts";
import { emptyMcpSession } from "../tools/mcp_tools.ts";
import {
  copiedPassages,
  PRIVATE_TEXT_REMOVED,
  privateTextWarning,
  removePrivateText,
} from "../review/private_text.ts";
import {
  ToolGate,
  toolBudgetChars,
  toolResultMaxChars,
  type ToolUsage,
} from "../ai/tool_gate.ts";
import {
  diffReport,
  DIAGRAM_PROMPT_RULES,
  NO_DIAGRAM_RULES,
  reviewGuidesBlock,
  reviewSystemPrompt,
  toolGuidance,
} from "./review_prompt.ts";
import { severitySection } from "./review_copy.ts";
import { reviewSystemPromptBlock } from "../review/system_prompt.ts";
import { readDiffMaxChars } from "./diff_summary.ts";
import { intentField, intentPromptNote } from "../review/intent.ts";
import { companionSection } from "../review/companions.ts";
import {
  type ReviewCompanions,
  splitCompanionFindings,
  splitCompanionObjects,
  withCompanionTools,
} from "./companion_tools.ts";
import type { ResolvedFinding } from "../review/carry_over.ts";
import {
  mermaidToolFields,
  plantumlPromptRules,
  renderDiagrams,
} from "../review/diagram.ts";
import {
  diffFileFromGithub,
  diffFileFromRevision,
  type DiffFile,
  type PlannedFile,
} from "./diff_plan.ts";
import { prepareReviewDiff } from "./review_diff.ts";
import { type Coverage, type CoverageWarning } from "../review/coverage.ts";
import {
  applyExclude,
  excludedPromptNote,
  excludeGlobsFor,
  excludeLabel,
} from "./exclude.ts";
import { readConfig } from "../config.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import { getEnv } from "../util/runtime.ts";
import {
  FINDINGS_JSON_INSTRUCTIONS,
  FINDINGS_JSON_SCHEMA,
  type JsonReview,
  parsedFinding,
  reviewFromJson,
  unreadableNote,
  reviewMarkdown,
} from "./findings_json.ts";
import type { ReviewAnswer } from "./answer.ts";
import type { Snapshot } from "./snapshot.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
  Options,
} from "../types.ts";
import { getPull, type GitHubPull } from "../github/pull.ts";
import { aiProviderName } from "../ai/provider.ts";

type UsageSink = (response: AiResponse) => Promise<void>;
type ProgressSink = (message: string) => void;

/** One line naming the provider and the two models a review will call, printed
 * before any AI request so the operator can see what is running. The low model
 * summarizes large diffs, the high model writes the review. */
export function modelSummary(options: Options): string {
  return (
    `models · provider=${aiProviderName(options)} · low=${options.lowModel ?? "unset"} · ` +
    `high=${options.highModel ?? "unset"}`
  );
}

/** A model id is never guessed here. Models go stale, and a build already
 * installed cannot fetch a fresher one, so the id to run comes from config
 * or a flag, set at least once by whoever runs it (Murat, 2026-09-28). */
/** The configured provider for one model. Built only when a call needs it:
 * a provider's constructor requires a real key, which a fake-AI run never has. */
function reviewProvider(
  options: Options,
  model: string | undefined,
  label: "low" | "high",
): AiProvider {
  const provider = createAiProvider(options, requiredModel(model, label));
  if (!provider) {
    throw new CliError(
      "missing_provider",
      "Review needs an AI provider.",
      "Run co-maintainer set --ai=... --token=...",
      EXIT_USAGE,
    );
  }
  return provider;
}

function requiredModel(
  model: string | undefined,
  label: "low" | "high",
): string {
  if (model) return model;
  throw new CliError(
    "missing_model",
    `No ${label} model is configured.`,
    `Run co-maintainer set --${label}-model=..., or pass --${label}-model=... on the command that needs it.`,
    EXIT_USAGE,
  );
}

export type ReviewExtras = {
  carryPrompt?: string;
  unchangedPaths?: string[];
  /** Where the review's tools run. Left out, a pull request review checks
   * the pull request out, and a workspace review is a push review, which
   * checks out the pushed commit only for codegraph. */
  tools?: ReviewToolSource;
  /** The pull request and its files, already read by the caller. The review
   * then makes neither request, so it judges what the caller stored. */
  prefetched?: { pull: GitHubPull; files: Json[]; reviews?: Json[] };
  /** The request's job name, `review_local` when left out. */
  job?: string;
  /** Pull request files to review although the compare of this round does
   * not list them: files an earlier round dropped or withheld and nobody
   * touched since. A file the compare lists is not added twice. */
  resend?: Json[];
  /** The provider that summarizes large diffs. Left out, a low-model provider
   * is built from the options. */
  summaryAi?: AiProvider;
  /** True when this mode's next run leaves out the files this run saw, so it
   * sends the ones this run dropped. Only then do the warnings promise a
   * later round. Left out, they do not. */
  catchesUp?: boolean;
  /** Stop from the dashboard. An AI call that already started finishes, and
   * no new one starts: no further tool round, retry or improvement pass. */
  signal?: AbortSignal;
  /** True in `serve`: a pull request from a fork gets no MCP tools unless
   * the repository sets `mcpAllowForks`. */
  mcpForkRule?: boolean;
  /** `--with` companions: read as context, never reviewed. */
  companions?: ReviewCompanions;
  /** Review a repository that has no guides, instead of stopping with
   * `not_initialized`. Only the serverless GitHub Action sets it. */
  allowNoGuides?: boolean;
};

/** The review's tools, and the private text of its companions, which goes
 * through the copied-passage check with the MCP results. */
type PrivateTools = ReviewTools & { companionPrivate?: () => string[] };

/** What a review run returns to every flow. */
export type ReviewOutcome = AiResponse & {
  /** The findings and verdicts of a JSON answer. Left out when the answer was
   * not JSON, and then `text` is all there is (`answerFindings`). */
  structured?: ReviewAnswer["structured"];
  /** Set when a model answer could not be read. The review failed: nothing
   * may approve, exit 0 or be carried to the next round. */
  failure?: AnswerFailure;
  /** The files the model received this round (`pathsSeenInRound`). A flow
   * that saves a round saves them through `visiblePathsToSave`, which adds
   * the files it skipped as unchanged. */
  visiblePaths: string[];
  guideBuiltAt: string | null;
  /** What the finding references resolve against: the `RULES.json` and the
   * codebase conventions this review was given. Never sent to the model. */
  referenceContext: ReferenceContext;
  codegraphState: "used" | "disabled" | "unavailable";
  coverage: Coverage;
  /** The files the repository's exclude pattern dropped before the diff was
   * built, for the Metadata block. Left out when it dropped none. */
  excluded?: { count: number; pattern: string };
  /** A pull request's files with no line to read: binary, empty or
   * permission-only. */
  binaryFiles?: string[];
  /** No file of the pull request has text changes to review: each one is
   * binary, renamed without changes or excluded. */
  noTextChanges?: boolean;
  /** `diff_dropped`, `diff_withheld`, `summary_failed`,
   * `tool_budget_spent`, the MCP warnings and `private_text_removed`. */
  warnings: CoverageWarning[];
  /** What the review's tools did, for `usage.tools`. */
  tools: ToolUsage;
  /** The MCP servers that started for this review, by name. */
  mcpServers: string[];
  /** Every changed file of the subject, for the result's `revision` block. */
  diffStats: { files: number; additions: number; deletions: number };
  /** Findings the model placed on a companion file, with no location. They
   * are shown with the review and never carried to the next round. */
  companionFindings?: ResolvedFinding[];
};

/** Summaries run on the low model, whatever provider the caller handed in for
 * the review itself. A server with no low model configured summarized with
 * the review's provider before, and still does, so no review fails for it. */
export function summaryProvider(
  options: Options,
  reviewAi: AiProvider,
  report: ProgressSink,
  extras?: ReviewExtras,
): AiProvider {
  if (extras?.summaryAi) return extras.summaryAi;
  if (getEnv("CM_FAKE_AI") === "1") return new FakeAiProvider();
  if (!options.lowModel) {
    report("no low model is configured · summaries use the review model");
    return reviewAi;
  }
  return reviewProvider(options, options.lowModel, "low");
}

/** The listed files, then each of `resend` the list does not have. */
function withResent(listed: Json[], resend: Json[] | undefined): Json[] {
  if (!resend?.length) return listed;
  const names = new Set(listed.map((file) => String(file.filename ?? "")));
  return [
    ...listed,
    ...resend.filter((file) => !names.has(String(file.filename ?? ""))),
  ];
}

function diffStats(files: DiffFile[]): ReviewOutcome["diffStats"] {
  return {
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

/** Stops the MCP servers of every tool preparation a review started,
 * however the review ended. A preparation that failed stopped its own. */
async function stopMcp(opened: Promise<ReviewTools>[]): Promise<void> {
  await Promise.all(
    opened.map((tools) =>
      tools.then(
        (ready) => ready.mcp.stop(),
        () => {},
      ),
    ),
  );
}

/** Private results as stored and as the model saw them, with secrets
 * masked, so a copied passage that holds a mask is still found. */
function asSent(results: string[]): string[] {
  const masked = results
    .map((result) => maskSecrets(result).text)
    .filter((text, index) => text !== results[index]);
  return [...results, ...masked];
}

/** The rendered review with every passage copied from a private MCP result
 * removed, and the review's MCP warnings. It runs before the text is
 * printed, posted or stored, in every mode. */
function withoutPrivateText(
  reviewText: string,
  reviewTools: PrivateTools,
): { text: string; warnings: CoverageWarning[] } {
  const privacy = removePrivateText(
    reviewText,
    asSent(reviewTools.mcp.privateResults()),
  );
  // A private companion's patches and search results, counted on their own
  // so the warning names where the passage came from.
  const companion = removePrivateText(
    privacy.text,
    asSent(reviewTools.companionPrivate?.() ?? []),
  );
  return {
    text: companion.text,
    warnings: [
      ...reviewTools.mcp.warnings(),
      ...privateTextWarning(privacy.removed),
      ...privateTextWarning(companion.removed, "a private companion"),
    ],
  };
}

/** {@link removePrivateText} on every text field of a JSON answer. A path of
 * a file the review showed the model is the repository's own and stays, so a
 * private result that names it does not unplace the finding. */
function scrubReview(
  review: JsonReview,
  privateResults: string[],
  knownPaths: Set<string>,
): { review: JsonReview; removed: number } {
  let removed = 0;
  const scrub = (text: string) => {
    const result = removePrivateText(text, privateResults);
    removed += result.removed;
    return result.text;
  };
  const scrubPath = (path: string) =>
    knownPaths.has(path) ? path : scrub(path);
  const findings = review.findings.map((finding) => {
    let body = scrub(finding.body);
    let { suggestion } = finding;
    const copied = copiedPassages(suggestion, privateResults);
    if (copied > 0) {
      removed += copied;
      suggestion = "";
      body = `${body}\n\n${PRIVATE_TEXT_REMOVED}`;
    }
    return {
      ...finding,
      path: scrubPath(finding.path),
      title: scrub(finding.title),
      symbol: scrub(finding.symbol),
      body,
      suggestion,
      references: finding.references.map(scrub),
    };
  });
  const previous = review.previous.map((verdict) => ({
    ...verdict,
    id: scrub(verdict.id),
    ...(verdict.path ? { path: scrubPath(verdict.path) } : {}),
  }));
  return { review: { ...review, findings, previous }, removed };
}

/** {@link withoutPrivateText} for a JSON answer. */
function withoutPrivateObjects(
  review: JsonReview,
  reviewTools: PrivateTools,
  knownPaths: Set<string>,
): { review: JsonReview; warnings: CoverageWarning[] } {
  const privacy = scrubReview(
    review,
    asSent(reviewTools.mcp.privateResults()),
    knownPaths,
  );
  const companion = scrubReview(
    privacy.review,
    asSent(reviewTools.companionPrivate?.() ?? []),
    knownPaths,
  );
  return {
    review: companion.review,
    warnings: [
      ...reviewTools.mcp.warnings(),
      ...privateTextWarning(privacy.removed),
      ...privateTextWarning(companion.removed, "a private companion"),
    ],
  };
}

/** The answer as it leaves the review: private text removed, companion
 * findings taken out and diagrams rendered, on the objects of a JSON answer
 * or on the Markdown of any other. */
function finishedAnswer(
  draft: { text: string; review?: JsonReview },
  reviewTools: PrivateTools,
  options: Options,
  extras: ReviewExtras | undefined,
  knownPaths: Set<string>,
): {
  text: string;
  structured?: ReviewAnswer["structured"];
  warnings: CoverageWarning[];
  companionFindings: ResolvedFinding[];
} {
  const companions = extras?.companions?.list;
  if (!draft.review) {
    const kept = withoutPrivateText(draft.text, reviewTools);
    const moved = splitCompanionFindings(kept.text, companions);
    return {
      text: `${severitySection()}\n${renderDiagrams(moved.text, options)}`,
      warnings: kept.warnings,
      companionFindings: moved.findings,
    };
  }
  const kept = withoutPrivateObjects(draft.review, reviewTools, knownPaths);
  const moved = splitCompanionObjects(kept.review.findings, companions);
  const review = {
    findings: moved.kept.map((finding) => ({
      ...finding,
      body: renderDiagrams(finding.body, options),
    })),
    previous: kept.review.previous,
    unreadable: kept.review.unreadable,
  };
  const unread = review.unreadable
    ? [
        {
          code: "unreadable_findings",
          message: unreadableNote(review.unreadable),
        },
      ]
    : [];
  return {
    text: `${severitySection()}\n${reviewMarkdown(review)}`,
    structured: {
      findings: review.findings.map(parsedFinding),
      verdicts: review.previous,
      ...(review.unreadable ? { unreadable: review.unreadable } : {}),
    },
    warnings: [...kept.warnings, ...unread],
    companionFindings: moved.findings,
  };
}

/** Prints model text under a debug heading after the same copied-passage
 * check, so a private MCP passage never reaches the terminal either. */
function printDebugText(
  heading: string,
  text: string,
  reviewTools: PrivateTools,
): void {
  const kept = removePrivateText(text, [
    ...reviewTools.mcp.privateResults(),
    ...(reviewTools.companionPrivate?.() ?? []),
  ]).text;
  console.log(`\n----- ${heading} -----\n${kept}\n`);
}

/** The prepared tools with what the review's companions add. Without
 * companions they are the same tools. */
function companionTools(
  tools: ReviewTools,
  prepared: { planned: PlannedFile[] },
  options: Options,
  extras: ReviewExtras | undefined,
): PrivateTools {
  if (!extras?.companions?.list.length) return tools;
  const added = withCompanionTools(tools.tools, extras.companions, {
    repo: options.repo,
    planned: prepared.planned,
    readDiffMaxChars: readDiffMaxChars(readConfig().repos?.[options.repo]),
  });
  return {
    ...tools,
    tools: added.tools,
    companionPrivate: added.privateResults,
  };
}

/** One review's tool gate, from the repository's settings. */
function reviewGate(repo: string): ToolGate {
  const repoConfig = readConfig().repos?.[repo];
  return new ToolGate({
    resultMaxChars: toolResultMaxChars(repoConfig),
    budgetChars: toolBudgetChars(repoConfig),
  });
}

type UsageSinkForNormalize = UsageSink;

/** An AI call a Stop can cut between tool rounds. The calls made before the
 * Stop are paid, so their cost is recorded before the stop goes on up. */
async function stoppable(
  call: Promise<AiResponse>,
  usage: UsageSink | undefined,
): Promise<AiResponse> {
  try {
    return await call;
  } catch (error) {
    const partial = (error as StoppedLoopError).partial;
    if (partial && usage) await usage(partial);
    throw error;
  }
}

/** Reads a model reply as findings, with the Markdown that shows them.
 * A reply that is not usable JSON is retried once with an explicit reminder.
 * When that fails too, or either reply was cut off at the token limit,
 * `failure` says so and the review counts as failed. */
async function normalizeReviewResponse(
  provider: AiProvider,
  request: AiRequest,
  response: AiResponse,
  extraTools: ToolHandler[],
  maxToolRounds: number,
  usage: UsageSinkForNormalize | undefined,
  report: ProgressSink,
  options: Options,
  gate: ToolGate,
  reviewTools: PrivateTools,
  signal?: AbortSignal,
): Promise<{ text: string; review?: JsonReview; failure?: AnswerFailure }> {
  const reportUnlabelled = ({ unlabelled }: JsonReview) => {
    if (unlabelled) {
      report(
        `${unlabelled} finding(s) had no blocking field and were read as non-blocking`,
      );
    }
  };
  const direct = reviewFromJson(response.text);
  if (direct !== undefined) {
    reportUnlabelled(direct);
    return {
      text: reviewMarkdown(direct),
      review: direct,
      ...(response.cutOff ? { failure: "cut_off" as const } : {}),
    };
  }
  report("AI response was not valid JSON, asking once more");
  const retry = await stoppable(
    completeWithMermaidTools(
      provider,
      {
        ...request,
        job: "review_pull_request_retry",
        prompt: `${request.prompt}\n\nThe previous answer was not valid JSON. Return only the JSON object described above, with no prose and no code fence.`,
      },
      1,
      extraTools,
      maxToolRounds,
      { signal, gate },
    ),
    usage,
  );
  if (usage) await usage(retry);
  if (options.debug) {
    console.log(
      `[debug] JSON retry response · input=${retry.tokensIn} tokens · output=${retry.tokensOut} tokens`,
    );
    printDebugText("JSON RETRY", retry.text, reviewTools);
  }
  const afterRetry = reviewFromJson(retry.text);
  const cutOff = response.cutOff || retry.cutOff;
  if (afterRetry !== undefined) {
    reportUnlabelled(afterRetry);
    return {
      text: reviewMarkdown(afterRetry),
      review: afterRetry,
      ...(cutOff ? { failure: "cut_off" as const } : {}),
    };
  }
  report("AI response was still not JSON, the review failed");
  return { text: "", failure: cutOff ? "cut_off" : "invalid_json" };
}

export { clampToolRounds };

// Uncapped, --improve-matrix scales maxTokens past what most providers'
// 128k-token context can hold on its own, before the prompt even counts.
export function clampImproveMatrix(matrix: number): number {
  return Math.min(Math.max(1, matrix), 4);
}

export async function readGuide(repo: string, name: string): Promise<string> {
  const guides = await loadGuides(repo);
  switch (name) {
    case "PR_REVIEW_GUIDE.md":
      return guides.shortGuide;
    case "PR_REVIEW_DETAILED_GUIDE.md":
      return guides.detailed;
    case "CODEBASE.md":
      return guides.codebase;
    case "SKILL.md":
      return guides.skill;
    default:
      return "";
  }
}

export type { Snapshot };

/** `Promise.all`, except that when several fail the error is the first in
 * list order, not the first in time. For a pull request that does not exist
 * every read fails, and only the read of the pull request itself says so:
 * the comments read is an `issues/N` endpoint, which names the repository. */
async function allInOrder<T extends readonly unknown[]>(values: {
  [K in keyof T]: T[K] | Promise<T[K]>;
}): Promise<T> {
  const settled = await Promise.allSettled(values);
  const failed = settled.find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map(
    (item) => (item as PromiseFulfilledResult<unknown>).value,
  ) as unknown as T;
}

/** The log line for a review whose provider refused the reasoning level, so
 * the setting is not silently ignored. */
export function reasoningDroppedLine(request: AiRequest): string {
  return `reasoning · the provider refused level ${request.reasoningEffort ?? "default"}, the review ran without it`;
}

export async function reviewPullRequest(
  client: GitHubClient,
  options: Options,
  usage?: UsageSink,
  snapshot?: Snapshot,
  ai?: AiProvider,
  progress?: ProgressSink,
  extras?: ReviewExtras,
): Promise<ReviewOutcome> {
  const opened: Promise<ReviewTools>[] = [];
  try {
    return await pullRequestReview(
      client,
      options,
      usage,
      snapshot,
      ai,
      progress,
      extras,
      opened,
    );
  } finally {
    await stopMcp(opened);
  }
}

/** What the steps of one pull request review all read. */
type PullRun = {
  options: Options;
  number: number;
  extras: ReviewExtras | undefined;
  report: ProgressSink;
};

type ReviewGuides = Awaited<ReturnType<typeof loadGuides>>;

/** The pull request, its comments and reviews, and the repository's guides. */
async function readPullContext(client: GitHubClient, run: PullRun) {
  const { options, number, extras, report } = run;
  report(`loading PR context for ${options.repo}#${number}`);
  const [pr, allComments, allReviews, guides] = await allInOrder([
    extras?.prefetched?.pull ?? getPull(client, options.repo, number),
    client.pages<Json>(`repos/${options.repo}/issues/${number}/comments`),
    extras?.prefetched?.reviews ??
      client.pages<Json>(`repos/${options.repo}/pulls/${number}/reviews`),
    loadGuides(options.repo),
  ]);
  const { shortGuide, codebase, skill } = guides;
  report(
    `context loaded · comments=${allComments.length} · reviews=${allReviews.length} · ` +
      `guide=${shortGuide.length || skill.length} chars · codebase=${codebase.length} chars`,
  );
  return { pr, allComments, allReviews, guides };
}

/** The comments and reviews from before the snapshot, and the changed files
 * the exclude rules keep. Stops when the repository has no guide. */
async function selectMaterial(
  client: GitHubClient,
  run: PullRun,
  snapshot: Snapshot | undefined,
  context: Awaited<ReturnType<typeof readPullContext>>,
) {
  const { options, number, extras, report } = run;
  const { pr, allComments, allReviews, guides } = context;
  const { shortGuide, detailed, codebase, skill } = guides;
  const guide = shortGuide || skill;
  const before = (item: Json) =>
    !snapshot || String(item.created_at ?? "") < snapshot.before;
  const comments = allComments.filter(before);
  const reviews = allReviews.filter(before);
  const listedFiles = snapshot
    ? (((
        await client.request<Json>(
          `repos/${options.repo}/compare/${
            snapshot.base ?? pr.base?.ref ?? "main"
          }...${snapshot.commit}`,
        )
      ).files as Json[]) ?? [])
    : (extras?.prefetched?.files ??
      (await client.pages<Json>(
        `repos/${options.repo}/pulls/${number}/files`,
      )));
  const excludePattern = readConfig().repos?.[options.repo]?.reviewExclude;
  const excludeGlobs = excludeGlobsFor(
    readConfig().repos?.[options.repo]?.reviewExcludeGlobs,
    options.reviewExcludeGlobs,
  );
  const excludedBy = excludeLabel(excludePattern, excludeGlobs);
  const { kept: files, excluded } = applyExclude(
    withResent(listedFiles, extras?.resend),
    excludePattern,
    report,
    excludeGlobs,
  );
  report(`diff files loaded · ${files.length} files`);
  if (excluded > 0) {
    report(`excluded · ${excluded} files by the exclude pattern or --exclude`);
  }
  if (!guide) {
    throw notInitializedError(options.repo);
  }
  if (options.debug) {
    console.log(
      `[debug] guides · short=${guide.length} chars · detailed=${detailed.length} chars · codebase=${codebase.length} chars`,
    );
    console.log(
      `[debug] PR #${number} · comments=${comments.length} · reviews=${reviews.length} · files=${files.length}`,
    );
  }

  return { guide, comments, reviews, files, excluded, excludedBy };
}

/** Splits the changed files into the author's own and those that arrived by
 * a merge, leaving out the paths unchanged since the last round. */
async function resolveScope(
  run: PullRun,
  snapshot: Snapshot | undefined,
  pr: GitHubPull,
  files: Json[],
) {
  const { options, extras, report } = run;
  // What the author actually wrote this round, as opposed to code that
  // arrived by merging the default branch in, see scope.ts. A re-review
  // round's diff regularly carries a `merge main` that dwarfs the PR's own
  // change and that no human reviewer reads either, --review-upstream turns
  // this off and reviews everything, matching the pre-scope behavior.
  const headSha = snapshot?.commit ?? pr.head?.sha ?? "";
  const baseRevision = snapshot?.base ?? pr.base?.ref ?? "main";
  if (options.reviewUpstream) {
    report("scope skipped · --review-upstream");
  } else if (!headSha) {
    report("scope skipped · no head commit for this pull request");
  }
  let cloneFailed = false;
  const scope =
    options.reviewUpstream || !headSha
      ? undefined
      : await computeScope(options.repo, baseRevision, headSha, {
          onCloneFailure: () => {
            cloneFailed = true;
          },
        });
  if (!options.reviewUpstream && headSha && !scope) {
    report(
      cloneFailed
        ? "diff only: repo could not be cloned, run `gh auth setup-git` or set up a git credential helper"
        : "scope unavailable · reviewing every changed file",
    );
  }

  const named = files.map((file) => {
    const value = file as Json;
    return { file: value, path: String(value.filename ?? "") };
  });
  const unchanged = new Set(extras?.unchangedPaths ?? []);
  const ownFiles = (
    scope ? named.filter(({ path }) => !scope.upstreamFiles.has(path)) : named
  ).filter(({ path }) => !unchanged.has(path));
  const upstreamFiles = scope
    ? named.filter(({ path }) => scope.upstreamFiles.has(path))
    : [];
  if (scope) {
    report(
      `scope resolved · own=${ownFiles.length} files · upstream=${upstreamFiles.length} files`,
    );
  }

  return { headSha, named, ownFiles, upstreamFiles };
}

type ScopedFiles = Awaited<ReturnType<typeof resolveScope>>;

/** The diff the model reads and the tools it may call. The preparation of
 * the tools is added to `opened`, so their MCP servers are stopped. */
async function prepareDiffAndTools(
  run: PullRun,
  pr: GitHubPull,
  scoped: ScopedFiles,
  ai: AiProvider | undefined,
  usage: UsageSink | undefined,
  opened: Promise<ReviewTools>[],
) {
  const { options, number, extras, report } = run;
  const { headSha, ownFiles } = scoped;
  const masks = countMasks(
    ai ?? reviewProvider(options, options.highModel, "high"),
  );
  const provider = masks.provider;
  const diagrams = provider.supportsTools !== false;
  const preparing = prepareReviewDiff({
    files: ownFiles.map(({ file }) => diffFileFromGithub(file)),
    unchangedPaths: extras?.unchangedPaths,
    catchesUp: extras?.catchesUp ?? false,
    tools: diagrams,
    concurrency: options.aiConcurrent,
    readDiffMaxChars: readDiffMaxChars(readConfig().repos?.[options.repo]),
    limits: diffLimitsFrom(readConfig().repos?.[options.repo]),
    summaryProvider: () => summaryProvider(options, provider, report, extras),
    usage,
    report,
  });
  // The pull request's checkout serves codegraph and search alike, and is
  // made while the diff is prepared. In serve, a pull request from a fork
  // starts no MCP server unless the repository allows it.
  const mcp = !extras?.mcpForkRule || mcpAllowedForPull(pr, options.repo);
  if (!mcp && readConfig().repos?.[options.repo]?.mcpServers) {
    report("Review tools MCP · off for a pull request from a fork");
  }
  const source: ReviewToolSource | undefined =
    extras?.tools ??
    (headSha
      ? {
          kind: "checkout",
          pr: number,
          commit: headSha,
          search: true,
          allowInstall: options.allowToolInstall,
          mcp,
        }
      : undefined);
  const preparingTools: Promise<ReviewTools> = source
    ? prepareReviewTools(
        source,
        options,
        preparing.then((plan) => plan.tools),
      )
    : preparing.then((plan) => ({
        tools: plan.tools,
        codegraph: [],
        mcp: emptyMcpSession(),
      }));
  opened.push(preparingTools);
  const [prepared, preparedTools] = await Promise.all([
    preparing,
    preparingTools,
  ]);
  const reviewTools = companionTools(preparedTools, prepared, options, extras);
  if (options.useCodegraph) {
    report(
      `codegraph tools · ${reviewTools.codegraph.length > 0 ? "ready" : "unavailable"}`,
    );
  }
  const extraTools: ToolHandler[] = reviewTools.tools;
  const gate = reviewGate(options.repo);

  // Bigger own-scope diffs need more codegraph round-trips to trace, fixed
  // at 3 rounds regardless of size caused the model to run out mid-review on
  // large PRs (verified via a tokio benchmark run: it hallucinated fake
  // tool-call text instead of a finding once tools were dropped).
  const totalDiffLines = ownFiles.reduce(
    (sum, { file }) => sum + Number(file.changes ?? 0),
    0,
  );
  const maxToolRounds = clampToolRounds(totalDiffLines);
  report(
    `tool rounds · ${maxToolRounds} (own diff ${totalDiffLines} changed lines)`,
  );

  return {
    masks,
    provider,
    diagrams,
    prepared,
    reviewTools,
    extraTools,
    gate,
    maxToolRounds,
  };
}

/** The DIFF section: the own diff, then the paths that are only context. */
function promptDiff(
  ownDiff: string,
  upstreamFiles: ScopedFiles["upstreamFiles"],
  excluded: number,
  extras: ReviewExtras | undefined,
): string {
  const unchangedListing = extras?.unchangedPaths?.length
    ? `\nUNCHANGED SINCE LAST REVIEW (paths only, do not re-report findings here):\n${extras.unchangedPaths
        .map((path) => `- ${path}`)
        .join("\n")}`
    : "";
  const upstreamListing = upstreamFiles
    .map(
      ({ file, path }) =>
        `- ${path} (+${Number(file.additions ?? 0)} -${Number(file.deletions ?? 0)})`,
    )
    .join("\n");
  const excludedNote = excludedPromptNote(excluded);
  return upstreamFiles.length === 0
    ? `${ownDiff}${unchangedListing}${excludedNote}`
    : `${ownDiff}

UPSTREAM CONTEXT: arrived via a merge this round, not authored by this pull
request. Do not raise a finding located only in this code. Only note an
interaction if the pull request's own change above relies on or conflicts with
one of these files, and never mark that finding blocking:
${upstreamListing}${unchangedListing}${excludedNote}`;
}

/** The text of the review request. */
function pullPrompt(
  run: PullRun,
  parts: {
    pr: GitHubPull;
    files: Json[];
    comments: Json[];
    reviews: Json[];
    diagrams: boolean;
    extraTools: ToolHandler[];
    diff: string;
  },
): string {
  const { options, number, extras } = run;
  const { pr, files, comments, reviews, diagrams, extraTools, diff } = parts;
  const carryBlock = extras?.carryPrompt ? `${extras.carryPrompt}\n` : "";
  return `Review this pull request against the repository's review guide and
codebase conventions. Find only actionable code-level violations supported by
the diff and either the guide or the codebase conventions. A pull request
that departs from how this repository's own code is actually written is a
valid finding even when the review guide has no matching rule.
Do not repeat existing review comments unless the diff still contains the issue.
Do not invent requirements. Ignore bot noise and historical PR identities.
Reason thoroughly, then answer with the JSON object described below and nothing
else. There is no fixed number of findings. Return every independently
actionable finding supported by the diff and guide, including zero findings
when appropriate. Do not stop early. Inspect all supplied diff text first and
return the natural count. If the diff contains a truncation marker, limit
claims to the supplied text and do not imply that omitted files were reviewed.
Do not invent low-value findings.
When the DIFF section below has an UPSTREAM CONTEXT part, that code arrived
through a merge and was not authored by this pull request. Do not raise a
finding located only there, and never mark blocking a finding whose only
support is upstream context.
${toolGuidance(diagrams ? extraTools : [])}
Keep the default finding's "body" under 120 words excluding an optional
suggestion. Write prose only: do not emit Markdown headings, a Location line,
backticks around the path, or the sentence "If you'd like me to explain it in
more detail, please ask." Our code renders the heading, the location, and the
suggestion from your JSON fields. Use P0-P3 severity, and true for blocking.
Every diff line in the DIFF section starts with its line number in the new
file. Copy "lineFrom" and "lineTo" from that column instead of counting from
the @@ header. Removed lines have no number, so anchor a finding about removed
code to the nearest numbered line.
${diagrams ? (plantumlPromptRules(options) ?? DIAGRAM_PROMPT_RULES) : NO_DIAGRAM_RULES}
${FINDINGS_JSON_INSTRUCTIONS}

PULL REQUEST:
${JSON.stringify({
  number,
  title: pr.title ?? "",
  body: pr.body ?? "",
  ...intentField(options.reviewIntent),
  state: pr.state,
  changedFiles: files.map((file) => String((file as Json).filename ?? "")),
  existingComments: comments.map((comment) =>
    String((comment as Json).body ?? ""),
  ),
  existingReviews: reviews.map((review) => String((review as Json).body ?? "")),
})}${intentPromptNote(options.reviewIntent)}${companionSection(extras?.companions?.list)}

${carryBlock}DIFF:
${diff}`;
}

/** What every model call of one review shares. */
type ModelRun = {
  options: Options;
  provider: AiProvider;
  extraTools: ToolHandler[];
  maxToolRounds: number;
  gate: ToolGate;
  reviewTools: PrivateTools;
  usage: UsageSink | undefined;
  report: ProgressSink;
  signal: AbortSignal | undefined;
};

type ModelAnswer = {
  /** The last reply, whose token counts and model the outcome carries. */
  response: AiResponse;
  text: string;
  review?: JsonReview;
  failure?: AnswerFailure;
};

/** The model request the first call and every later pass start from. */
function pullReviewRequest(
  options: Options,
  diagrams: boolean,
  guide: string,
  guides: ReviewGuides,
  prompt: string,
): AiRequest {
  const { detailed, codebase } = guides;
  const matrix = clampImproveMatrix(options.improveMatrix);
  return {
    job: "review_pull_request",
    system: `${reviewSystemPrompt(diagrams, options)}\n\n${reviewGuidesBlock(guide, detailed, codebase, guides.instructions)}${reviewSystemPromptBlock(options)}`,
    prompt,
    maxTokens: 24_000 * matrix,
    ...reasoningFields(),
    responseFormat: FINDINGS_JSON_SCHEMA,
    ...mermaidToolFields(options),
  };
}

/** The first model call, with its blank reply check and JSON retry. */
async function firstAnswer(
  model: ModelRun,
  request: AiRequest,
  diffChars: number,
): Promise<ModelAnswer> {
  const {
    options,
    provider,
    extraTools,
    maxToolRounds,
    gate,
    reviewTools,
    usage,
    report,
    signal,
  } = model;
  const { prompt } = request;
  report(
    `AI request · ${options.ai} · model=${options.highModel ?? "unset"} · ` +
      `prompt=${prompt.length} chars · maxTokens=${request.maxTokens}`,
  );
  if (options.debug) {
    console.log(
      `[debug] review prompt · ${prompt.length} chars · diff=${diffChars} chars`,
    );
    console.log(
      `[debug] ${options.ai} request · model=${
        options.highModel ?? "unset"
      } · maxTokens=${request.maxTokens}`,
    );
  }
  const response = await stoppable(
    completeWithMermaidTools(provider, request, 1, extraTools, maxToolRounds, {
      signal,
      gate,
    }),
    usage,
  );
  if (usage) await usage(response);
  report(
    `AI response · input=${response.tokensIn} tokens · output=${response.tokensOut} tokens`,
  );
  if (response.reasoningDropped) report(reasoningDroppedLine(request));
  if (options.debug) {
    console.log(
      `[debug] initial review response · input=${response.tokensIn} tokens · output=${response.tokensOut} tokens`,
    );
    printDebugText("INITIAL REVIEW", response.text, reviewTools);
  }
  if (!response.text.trim() && !response.cutOff) {
    throw new Error(
      `${aiProviderName(options)} returned an empty review. The reasoning budget may have been exhausted`,
    );
  }
  // The model returns JSON. We render the Markdown. A reply
  // that is not usable JSON is retried once, and then the review fails.
  // A blank reply has already failed above.
  const answer = await normalizeReviewResponse(
    provider,
    request,
    response,
    extraTools,
    maxToolRounds,
    usage,
    report,
    options,
    gate,
    reviewTools,
    signal,
  );
  return { response, ...answer };
}

/** The improve passes of --improve-matrix, each auditing the draft so far. */
async function improvedAnswer(
  model: ModelRun,
  request: AiRequest,
  matrix: number,
  first: ModelAnswer,
): Promise<ModelAnswer> {
  const {
    options,
    provider,
    extraTools,
    maxToolRounds,
    gate,
    reviewTools,
    usage,
    report,
    signal,
  } = model;
  const { prompt } = request;
  let { response, text: reviewText, review, failure } = first;
  // A failed answer leaves no draft worth improving.
  for (let pass = 2; pass <= matrix && !failure; pass++) {
    const improvementRequest: AiRequest = {
      ...request,
      job: "improve_review",
      prompt: `Audit the draft review below against the complete pull-request diff
and the supplied review guides. Preserve valid findings, correct inaccurate ones,
remove duplicate or unsupported ones, and add every missing actionable finding.
Do not stop early and do not invent requirements. Return the complete revised
review as the same JSON object the instructions above describe, and nothing else.

ORIGINAL REVIEW CONTEXT:
${prompt}

DRAFT REVIEW (Markdown rendering of the previous JSON answer):
${reviewText}`,
    };
    if (options.debug) {
      console.log(
        `[debug] improvement ${
          pass - 1
        } request · prompt=${improvementRequest.prompt.length} chars · maxTokens=${improvementRequest.maxTokens}`,
      );
    }
    report(`AI improvement pass ${pass - 1} of ${matrix - 1}`);
    response = await stoppable(
      completeWithMermaidTools(
        provider,
        improvementRequest,
        1,
        extraTools,
        maxToolRounds,
        { signal, gate },
      ),
      usage,
    );
    if (usage) await usage(response);
    report(
      `AI improvement response · input=${response.tokensIn} tokens · ` +
        `output=${response.tokensOut} tokens`,
    );
    if (!response.text.trim() && !response.cutOff) {
      throw new Error(
        `${aiProviderName(options)} returned an empty review improvement at pass ${pass - 1}`,
      );
    }
    const improved = await normalizeReviewResponse(
      provider,
      improvementRequest,
      response,
      extraTools,
      maxToolRounds,
      usage,
      report,
      options,
      gate,
      reviewTools,
      signal,
    );
    // A failed pass keeps the draft it was auditing.
    failure = improved.failure;
    if (improved.text) {
      reviewText = improved.text;
      review = improved.review;
    }
    if (options.debug) {
      console.log(
        `[debug] improvement ${
          pass - 1
        } response · input=${response.tokensIn} tokens · output=${response.tokensOut} tokens`,
      );
      printDebugText(`IMPROVED REVIEW ${pass - 1}`, reviewText, reviewTools);
    }
  }
  return { response, text: reviewText, review, failure };
}

/** What the run returns: the finished answer and what the review saw. */
function pullOutcome(
  run: PullRun,
  parts: {
    answer: ModelAnswer;
    guides: ReviewGuides;
    named: ScopedFiles["named"];
    excluded: number;
    excludedBy: ReturnType<typeof excludeLabel>;
    tools: Awaited<ReturnType<typeof prepareDiffAndTools>>;
  },
): ReviewOutcome {
  const { options, extras } = run;
  const { answer, guides, named, excluded, excludedBy, tools } = parts;
  const { prepared, reviewTools, gate, masks } = tools;
  const { response, text: reviewText, review, failure } = answer;
  const finished = finishedAnswer(
    { text: reviewText, review },
    reviewTools,
    options,
    extras,
    new Set(prepared.planned.map((file) => file.path)),
  );
  const subjectFiles = named.map(({ file }) => diffFileFromGithub(file));
  return {
    ...response,
    text: finished.text,
    ...(finished.structured ? { structured: finished.structured } : {}),
    ...(failure ? { failure } : {}),
    visiblePaths: prepared.seenPaths,
    guideBuiltAt: guides.guideBuiltAt,
    referenceContext: { rules: guides.rules, codebase: guides.codebase },
    codegraphState: codegraphState(options.useCodegraph, reviewTools.codegraph),
    coverage: prepared.coverage,
    warnings: [
      ...prepared.warnings,
      ...gate.warnings(),
      ...finished.warnings,
      ...secretsMaskedWarning(masks.count()),
    ],
    tools: gate.usage(),
    mcpServers: reviewTools.mcp.servers,
    diffStats: diffStats(subjectFiles),
    binaryFiles: subjectFiles
      .filter((file) => file.empty === "binary")
      .map((file) => file.path),
    noTextChanges: subjectFiles.every(
      (file) => file.empty === "binary" || file.empty === "renamed",
    ),
    ...(finished.companionFindings.length
      ? { companionFindings: finished.companionFindings }
      : {}),
    ...(excluded > 0 && excludedBy
      ? { excluded: { count: excluded, pattern: excludedBy } }
      : {}),
  };
}

async function pullRequestReview(
  client: GitHubClient,
  options: Options,
  usage: UsageSink | undefined,
  snapshot: Snapshot | undefined,
  ai: AiProvider | undefined,
  progress: ProgressSink | undefined,
  extras: ReviewExtras | undefined,
  opened: Promise<ReviewTools>[],
): Promise<ReviewOutcome> {
  if (!options.prNumber) throw new Error("review requires a PR number");
  const report = progress ?? (() => {});
  const run: PullRun = { options, number: options.prNumber, extras, report };
  report(modelSummary(options));
  const context = await readPullContext(client, run);
  const { pr, guides } = context;
  const material = await selectMaterial(client, run, snapshot, context);
  const { guide, comments, reviews, files, excluded, excludedBy } = material;
  const scoped = await resolveScope(run, snapshot, pr, files);
  const tools = await prepareDiffAndTools(run, pr, scoped, ai, usage, opened);
  const { prepared, diagrams, extraTools } = tools;
  const diff = promptDiff(
    prepared.diff,
    scoped.upstreamFiles,
    excluded,
    extras,
  );
  report(diffReport(prepared.sections.length, prepared.coverage));
  const prompt = pullPrompt(run, {
    pr,
    files,
    comments,
    reviews,
    diagrams,
    extraTools,
    diff,
  });
  const request = pullReviewRequest(options, diagrams, guide, guides, prompt);
  const model: ModelRun = {
    options,
    provider: tools.provider,
    extraTools,
    maxToolRounds: tools.maxToolRounds,
    gate: tools.gate,
    reviewTools: tools.reviewTools,
    usage,
    report,
    signal: extras?.signal,
  };
  const answer = await improvedAnswer(
    model,
    request,
    clampImproveMatrix(options.improveMatrix),
    await firstAnswer(model, request, diff.length),
  );
  return pullOutcome(run, {
    answer,
    guides,
    named: scoped.named,
    excluded,
    excludedBy,
    tools,
  });
}

/** Local workspace review, same prompt loop as PR review without GitHub. */
export async function reviewWorkspaceRevision(
  revision: Revision,
  options: Options,
  headSha: string,
  usage?: UsageSink,
  ai?: AiProvider,
  progress?: ProgressSink,
  extras?: ReviewExtras,
): Promise<ReviewOutcome> {
  const opened: Promise<ReviewTools>[] = [];
  try {
    return await workspaceReview(
      revision,
      options,
      headSha,
      usage,
      ai,
      progress,
      extras,
      opened,
    );
  } finally {
    await stopMcp(opened);
  }
}

/** The repository's guides. A workspace with none stops, unless the caller
 * allows it. */
async function loadWorkspaceGuides(
  options: Options,
  extras: ReviewExtras | undefined,
): Promise<{ guides: ReviewGuides; guide: string }> {
  const guides = await loadGuides(options.repo);
  const { shortGuide, skill } = guides;
  let guide = shortGuide || skill;
  if (!guide) {
    if (!extras?.allowNoGuides) throw notInitializedError(options.repo);
    guide = "None recorded.";
  }
  return { guides, guide };
}

/** The revision's files the exclude rules keep. */
function selectWorkspaceFiles(
  revision: Revision,
  options: Options,
  report: ProgressSink,
) {
  // The repository's exclude pattern applies here too, the same as on a pull
  // request: local, remote and push reviews all come through this path.
  const excludePattern = readConfig().repos?.[options.repo]?.reviewExclude;
  const excludeGlobs = excludeGlobsFor(
    readConfig().repos?.[options.repo]?.reviewExcludeGlobs,
    options.reviewExcludeGlobs,
  );
  const excludedBy = excludeLabel(excludePattern, excludeGlobs);
  const exclusion = applyExclude(
    revision.files
      .map((file) => diffFileFromRevision(file, revision.producer))
      .map((file) => ({
        filename: file.path,
        previous_filename: file.previousPath ?? undefined,
        file,
      })),
    excludePattern,
    report,
    excludeGlobs,
  );
  const excluded = exclusion.excluded;
  const files = exclusion.kept.map(({ file }) => file);
  if (excluded > 0) {
    report(`excluded · ${excluded} files by the exclude pattern or --exclude`);
  }
  return { files, excluded, excludedBy };
}

/** The diff the model reads and the tools it may call, without the files
 * unchanged since the last round. The preparation of the tools is added to
 * `opened`, so their MCP servers are stopped. */
async function prepareWorkspaceDiffAndTools(parts: {
  files: DiffFile[];
  options: Options;
  headSha: string;
  extras: ReviewExtras | undefined;
  report: ProgressSink;
  ai: AiProvider | undefined;
  usage: UsageSink | undefined;
  opened: Promise<ReviewTools>[];
}) {
  const { files, options, headSha, extras, report, ai, usage, opened } = parts;
  const unchanged = new Set(extras?.unchangedPaths ?? []);
  const ownFiles = files.filter(({ path }) => !unchanged.has(path));
  const masks = countMasks(
    ai ?? reviewProvider(options, options.highModel, "high"),
  );
  const provider = masks.provider;
  const diagrams = provider.supportsTools !== false;
  const prepared = await prepareReviewDiff({
    files: ownFiles,
    unchangedPaths: extras?.unchangedPaths,
    catchesUp: extras?.catchesUp ?? false,
    tools: diagrams,
    concurrency: options.aiConcurrent,
    readDiffMaxChars: readDiffMaxChars(readConfig().repos?.[options.repo]),
    limits: diffLimitsFrom(readConfig().repos?.[options.repo]),
    summaryProvider: () => summaryProvider(options, provider, report, extras),
    usage,
    report,
  });
  // Left out, this is a push review, which runs no MCP server.
  const preparingTools = prepareReviewTools(
    extras?.tools ?? {
      kind: "checkout",
      pr: 0,
      commit: headSha,
      search: false,
    },
    options,
    prepared.tools,
  );
  opened.push(preparingTools);
  const reviewTools = companionTools(
    await preparingTools,
    prepared,
    options,
    extras,
  );
  const extraTools: ToolHandler[] = reviewTools.tools;
  const gate = reviewGate(options.repo);
  const totalDiffLines = ownFiles.reduce((sum, file) => sum + file.changes, 0);
  const maxToolRounds = clampToolRounds(totalDiffLines);
  return {
    ownFiles,
    masks,
    provider,
    diagrams,
    prepared,
    reviewTools,
    extraTools,
    gate,
    maxToolRounds,
  };
}

/** The text of a workspace review request. */
function workspacePrompt(parts: {
  revision: Revision;
  options: Options;
  extras: ReviewExtras | undefined;
  ownFiles: DiffFile[];
  ownDiff: string;
  excluded: number;
  diagrams: boolean;
  extraTools: ToolHandler[];
}): string {
  const { revision, options, extras, ownFiles, ownDiff } = parts;
  const { excluded, diagrams, extraTools } = parts;
  const unchangedListing = extras?.unchangedPaths?.length
    ? `\nUNCHANGED SINCE LAST REVIEW (paths only):\n${extras.unchangedPaths
        .map((path) => `- ${path}`)
        .join("\n")}`
    : "";
  const carryBlock = extras?.carryPrompt ? `${extras.carryPrompt}\n` : "";
  return `Review these local changes against the repository's review guide and
codebase conventions. Find only actionable code-level violations supported by
the diff and either the guide or the codebase conventions.
Do not invent low-value findings. If the diff contains a truncation marker or a
file is summarized, limit claims to the supplied text and use read-full-diff or
codegraph tools before asserting behavior outside what was shown.
${toolGuidance(diagrams ? extraTools : [])}
${diagrams ? (plantumlPromptRules(options) ?? DIAGRAM_PROMPT_RULES) : NO_DIAGRAM_RULES}
${FINDINGS_JSON_INSTRUCTIONS}

WORKSPACE:
${JSON.stringify({
  branch: revision.baseLabel,
  ...intentField(revision.description),
  changedFiles: ownFiles.map(({ path }) => path),
})}${intentPromptNote(revision.description)}${companionSection(extras?.companions?.list)}

${carryBlock}DIFF:
${ownDiff}${unchangedListing}${excludedPromptNote(excluded)}`;
}

/** The first model call of a workspace review, with its blank reply check and
 * JSON retry. */
async function firstWorkspaceAnswer(
  model: ModelRun,
  request: AiRequest,
): Promise<ModelAnswer> {
  const {
    options,
    provider,
    extraTools,
    maxToolRounds,
    gate,
    reviewTools,
    usage,
    report,
    signal,
  } = model;
  const { prompt } = request;
  report(`AI request · prompt=${prompt.length} chars`);
  const response = await stoppable(
    completeWithMermaidTools(provider, request, 1, extraTools, maxToolRounds, {
      signal,
      gate,
    }),
    usage,
  );
  if (usage) await usage(response);
  if (response.reasoningDropped) report(reasoningDroppedLine(request));
  if (!response.text.trim() && !response.cutOff) {
    throw new Error(`${aiProviderName(options)} returned an empty review`);
  }
  const answer = await normalizeReviewResponse(
    provider,
    request,
    response,
    extraTools,
    maxToolRounds,
    usage,
    report,
    options,
    gate,
    reviewTools,
    signal,
  );
  return { response, ...answer };
}

/** The improve passes of --improve-matrix on a workspace review. */
async function improvedWorkspaceAnswer(
  model: ModelRun,
  request: AiRequest,
  matrix: number,
  first: ModelAnswer,
): Promise<ModelAnswer> {
  const {
    options,
    provider,
    extraTools,
    maxToolRounds,
    gate,
    reviewTools,
    usage,
    report,
    signal,
  } = model;
  const { prompt } = request;
  let { response, text: reviewText, review, failure } = first;
  // A failed answer leaves no draft worth improving.
  for (let pass = 2; pass <= matrix && !failure; pass++) {
    const improvementRequest: AiRequest = {
      ...request,
      job: "improve_review",
      prompt: `Audit the draft review below against the complete diff and guides.
Preserve valid findings, correct inaccurate ones, remove duplicate or
unsupported ones, and add every missing actionable finding. Re-check each
finding with codegraph when it depends on behavior outside the diff. Remove
findings that only looked plausible from the diff slice.
Return the complete revised review as the same JSON object, and nothing else.

ORIGINAL REVIEW CONTEXT:
${prompt}

DRAFT REVIEW (Markdown rendering of the previous JSON answer):
${reviewText}`,
    };
    response = await stoppable(
      completeWithMermaidTools(
        provider,
        improvementRequest,
        1,
        extraTools,
        maxToolRounds,
        { signal, gate },
      ),
      usage,
    );
    if (usage) await usage(response);
    const improved = await normalizeReviewResponse(
      provider,
      improvementRequest,
      response,
      extraTools,
      maxToolRounds,
      usage,
      report,
      options,
      gate,
      reviewTools,
      signal,
    );
    // A failed pass keeps the draft it was auditing.
    failure = improved.failure;
    if (improved.text) {
      reviewText = improved.text;
      review = improved.review;
    }
  }
  return { response, text: reviewText, review, failure };
}

/** What a workspace run returns: the finished answer and what it saw. */
function workspaceOutcome(parts: {
  answer: ModelAnswer;
  guides: ReviewGuides;
  options: Options;
  extras: ReviewExtras | undefined;
  files: DiffFile[];
  excluded: number;
  excludedBy: ReturnType<typeof excludeLabel>;
  tools: Awaited<ReturnType<typeof prepareWorkspaceDiffAndTools>>;
}): ReviewOutcome {
  const { answer, guides, options, extras, files } = parts;
  const { excluded, excludedBy, tools } = parts;
  const { prepared, reviewTools, gate, masks } = tools;
  const { response, text: reviewText, review, failure } = answer;
  const finished = finishedAnswer(
    { text: reviewText, review },
    reviewTools,
    options,
    extras,
    new Set(prepared.planned.map((file) => file.path)),
  );
  return {
    ...response,
    text: finished.text,
    ...(finished.structured ? { structured: finished.structured } : {}),
    ...(failure ? { failure } : {}),
    visiblePaths: prepared.seenPaths,
    guideBuiltAt: guides.guideBuiltAt,
    referenceContext: { rules: guides.rules, codebase: guides.codebase },
    codegraphState: codegraphState(options.useCodegraph, reviewTools.codegraph),
    coverage: prepared.coverage,
    warnings: [
      ...prepared.warnings,
      ...gate.warnings(),
      ...finished.warnings,
      ...secretsMaskedWarning(masks.count()),
    ],
    tools: gate.usage(),
    mcpServers: reviewTools.mcp.servers,
    diffStats: diffStats(files),
    ...(finished.companionFindings.length
      ? { companionFindings: finished.companionFindings }
      : {}),
    ...(excluded > 0 && excludedBy
      ? { excluded: { count: excluded, pattern: excludedBy } }
      : {}),
  };
}

async function workspaceReview(
  revision: Revision,
  options: Options,
  headSha: string,
  usage: UsageSink | undefined,
  ai: AiProvider | undefined,
  progress: ProgressSink | undefined,
  extras: ReviewExtras | undefined,
  opened: Promise<ReviewTools>[],
): Promise<ReviewOutcome> {
  const report = progress ?? (() => {});
  const signal = extras?.signal;
  report(modelSummary(options));
  const { guides, guide } = await loadWorkspaceGuides(options, extras);
  const { files, excluded, excludedBy } = selectWorkspaceFiles(
    revision,
    options,
    report,
  );
  const tools = await prepareWorkspaceDiffAndTools({
    files,
    options,
    headSha,
    extras,
    report,
    ai,
    usage,
    opened,
  });
  const { prepared, diagrams, extraTools } = tools;
  report(diffReport(prepared.sections.length, prepared.coverage));
  const prompt = workspacePrompt({
    revision,
    options,
    extras,
    ownFiles: tools.ownFiles,
    ownDiff: prepared.diff,
    excluded,
    diagrams,
    extraTools,
  });
  const request: AiRequest = {
    ...pullReviewRequest(options, diagrams, guide, guides, prompt),
    job: extras?.job ?? "review_local",
  };
  const model: ModelRun = {
    options,
    provider: tools.provider,
    extraTools,
    maxToolRounds: tools.maxToolRounds,
    gate: tools.gate,
    reviewTools: tools.reviewTools,
    usage,
    report,
    signal,
  };
  const answer = await improvedWorkspaceAnswer(
    model,
    request,
    clampImproveMatrix(options.improveMatrix),
    await firstWorkspaceAnswer(model, request),
  );
  return workspaceOutcome({
    answer,
    guides,
    options,
    extras,
    files,
    excluded,
    excludedBy,
    tools,
  });
}
