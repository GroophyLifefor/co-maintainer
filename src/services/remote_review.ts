import { VERSION } from "../version.ts";
import type { CoverageWarning } from "../review/coverage.ts";
import {
  parseStoredReferences,
  withResolvedReferences,
} from "../review/references.ts";
import { CliError } from "../errors.ts";
import {
  resolvedFromFirstReview,
  reviewCoverageFields,
  sortResolvedFindings,
  summaryCounts,
  toJsonFinding,
} from "../review/review_result.ts";
import {
  answerFindings,
  answerUnreadable,
  logParsed,
  answerVerdicts,
} from "../pr/answer.ts";
import { assertReadableAnswer } from "../review/failed_answer.ts";
import { codegraphToolHandlersForBridge } from "../pr/codegraph_tools.ts";
import { isCodegraphTool } from "../pr/review_tools.ts";
import {
  SEARCH_NON_CODE,
  SEARCH_NON_CODE_TOOL,
} from "../tools/search_non_code.ts";
import { type ReviewExtras, reviewWorkspaceRevision } from "../pr/reviewer.ts";
import {
  buildCarryPromptSection,
  classifyCarryItems,
  guideRebuiltSince,
  incrementalDiffPaths,
  resolveCarryOutcomes,
  type CarryPrevious,
} from "../review/carry_over.ts";
import { visiblePathsToSave } from "../review/visible_paths.ts";
import { remoteBridgeToolHandlers } from "../remote/tool_bridge.ts";
import {
  clientToolSession,
  declaredClientTools,
} from "../remote/declared_tools.ts";
import { REMOTE_KNOWN_TOOL_NAMES } from "../remote/schema.ts";
import { revisionFromSubmitJson } from "../remote/revision_from_submit.ts";
import {
  capCompanionPatches,
  companionsFromSubmit,
} from "../remote/companions.ts";
import {
  closeRemoteSession,
  openRemoteSession,
  setRemoteSyncResult,
} from "../remote/server/sessions.ts";
import {
  readConfig,
  remoteByokPolicy,
  remoteClientToolsPolicy,
  resolveRepoSettings,
  resolvedAiToken,
  reviewAiProvider,
} from "../config.ts";
import {
  dropByokKey,
  getByokKey,
  hasByokKey,
  registerByokKey,
} from "../remote/server/byok_keys.ts";
import { reviewBlockingFrom } from "../review/blocking.ts";
import {
  checkReviewSystemPrompt,
  reviewSystemPromptLimit,
} from "../review/system_prompt.ts";
import { loadGuides } from "../review/guides.ts";
import { serverDiagramOptions } from "../review/diagram.ts";
import type { Options } from "../types.ts";
import { withLogSink } from "../util/log.ts";
import { cancel, registerHandler, type LogFn } from "./jobs.ts";
import { recordAiCost } from "./setup.ts";
import {
  addResponseCost,
  costColumns,
  costUsage,
  emptyTally,
  settle,
} from "../util/cost.ts";
import { findRepoByFullName } from "../store/repos.ts";
import {
  deleteRemoteReviewInput,
  findRemoteReviewInputByRequest,
  getRemoteReviewInput,
  insertRemoteReviewInput,
} from "../store/remote_review_inputs.ts";
import {
  insertFinding,
  listCarryableFindingsForReview,
} from "../store/findings.ts";
import {
  deleteSubjectRevision,
  getOrCreateRemoteSubject,
  getSubjectRevision,
  parseRevisionFiles,
  parseVisiblePaths,
  saveSubjectRevision,
} from "../store/subjects.ts";
import {
  getReviewByJobId,
  insertRemoteReview,
  setReviewStatus,
} from "../store/reviews.ts";
import { insertJob, listJobsByQueueKey, setJobStatus } from "../store/jobs.ts";
import { getAppDb } from "../store/app_db.ts";
import type { RemoteTokenRow } from "../store/rows.ts";
import type { JobRow } from "../store/rows.ts";
import { withExtensions } from "../extensions/session.ts";
import { remoteContext } from "../extensions/contexts.ts";
import { reviewResultJson } from "../extensions/review_result.ts";
import { withExtensionsJson } from "../extensions/render_json.ts";
import { addExtensionCost } from "../extensions/cost.ts";

const REPO_UNAVAILABLE = "Sorry, we could not access this repository.";

/** A remote review failure whose `code` the client can branch on. `runJob`
 * stores `error.message`, so the text is what reaches the client's abort
 * message. */
class RemoteReviewError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RemoteReviewError";
    this.code = code;
  }
}

function remoteQueueKey(repo: string, branch: string, tokenId: string): string {
  return `remote:${repo}:${branch}:${tokenId}`;
}

/** True only for a provider *authentication* rejection: the providers raise
 * `openrouter_unauthorized`, `openai_unauthorized`, `anthropic_unauthorized`
 * and `opencode_unauthorized`. The list is explicit so an unrelated error that
 * happens to end in `_unauthorized` is not relabelled as a bad client key.
 */
function isProviderAuthError(error: unknown): boolean {
  return (
    error instanceof CliError &&
    [
      "openrouter_unauthorized",
      "openai_unauthorized",
      "anthropic_unauthorized",
      "opencode_unauthorized",
    ].includes(error.code)
  );
}

export function reviewOptionsForRepo(
  repo: string,
  useCodegraph: boolean,
  aiToken?: string,
  warn?: (message: string) => void,
): Options {
  const config = readConfig();
  const settings = resolveRepoSettings(config, repo);
  // `ai=none` falls back to OpenRouter here as it does for App reviews, so a
  // saved key keeps both kinds of review running.
  const ai = reviewAiProvider(settings.ai.value) as Options["ai"];
  return {
    command: "review",
    repo,
    debug: false,
    logTime: false,
    useCodegraph,
    improveMatrix: 1,
    ghConcurrent: 1,
    aiConcurrent: 3,
    auth: settings.auth.value as Options["auth"],
    githubPat: config.githubPat,
    ai,
    aiToken: aiToken ?? resolvedAiToken(config, ai),
    lowModel: settings.lowModel.value,
    highModel: settings.highModel.value,
    synthesisVersion: 17,
    includeCodebase: true,
    includePullRequests: true,
    includePullRequestChanges: true,
    includeCommitHistory: true,
    includeHowRepoWorks: true,
    onlyRequestChangedPr: false,
    reviewBlocking: reviewBlockingFrom(settings.reviewBlocking.value),
    reviewSystemPrompt: config.repos?.[repo]?.reviewSystemPrompt,
    ...serverDiagramOptions(config.repos?.[repo] ?? {}, repo, warn),
  };
}

function supersedeActiveRemoteJobs(
  queueKey: string,
  supersededBy: string,
): void {
  for (const job of listJobsByQueueKey(queueKey, ["queued", "running"])) {
    if (job.id === supersededBy) continue;
    // A superseded job never becomes terminal through `runJob`, so its BYOK
    // key must be dropped here or it would sit in memory for the process
    // lifetime, and its input row must go too so a later retry is not blocked
    // by a dead row.
    dropByokKey(job.id);
    if (job.status === "running") {
      cancel(job.id, "superseded");
    } else {
      deleteRemoteReviewInput(job.id);
      setJobStatus(job.id, "canceled", {
        superseded_by: supersededBy,
        cancel_reason: "superseded",
      });
    }
  }
}

type SubmitRefusal = { error: string; status: number; code: string };

type Submitted = { jobId: string; reviewId: string };

/** The answer to a request id this token already submitted, when its review is
 * still there. */
function retriedSubmit(
  tokenId: string,
  requestId: string,
): Submitted | SubmitRefusal | undefined {
  const existing = findRemoteReviewInputByRequest(tokenId, requestId);
  if (!existing) return undefined;
  // A retried submit must not change who pays: the key is not in the body
  // this time, so re-register it from the first request's recorded policy.
  const bill = existing.billed_to === "byok" ? "byok" : "server";
  if (bill === "byok" && !hasByokKey(existing.job_id)) {
    return {
      error: "Your key was not kept. Submit the review again.",
      status: 409,
      code: "byok_key_lost",
    };
  }
  const review = getReviewByJobId(existing.job_id);
  return review ? { jobId: existing.job_id, reviewId: review.id } : undefined;
}

/** The client's own key, checked against the server's policy. */
function submittedByokKey(
  body: Record<string, unknown>,
): { key: string | undefined } | SubmitRefusal {
  const byokRaw = body.byok as { key?: unknown } | undefined;
  const key =
    byokRaw && typeof byokRaw.key === "string" ? byokRaw.key : undefined;
  const policy = remoteByokPolicy();
  if (policy === "off" && key !== undefined) {
    return {
      error: "This server does not accept your own key.",
      status: 403,
      code: "byok_not_allowed",
    };
  }
  if (policy === "require" && key === undefined) {
    return {
      error: "This server requires your own key. Run with --remote-byok.",
      status: 403,
      code: "byok_required",
    };
  }
  return { key };
}

interface SubmittedText {
  storedRevision: unknown;
  systemPromptAdd: string | undefined;
  systemPromptOverride: string | undefined;
}

/** The client's instructions and intent, held to the repository's cap. */
function checkSubmittedText(
  body: Record<string, unknown>,
  promptLimit: number | null,
): SubmittedText | SubmitRefusal {
  const revision = body.revision ?? {};
  const systemPromptAdd =
    typeof body.systemPromptAdd === "string" ? body.systemPromptAdd : undefined;
  const systemPromptOverride =
    typeof body.systemPromptOverride === "string"
      ? body.systemPromptOverride
      : undefined;
  for (const [field, value] of [
    ["systemPromptAdd", systemPromptAdd],
    ["systemPromptOverride", systemPromptOverride],
  ] as const) {
    if (value === undefined) continue;
    const problem = checkReviewSystemPrompt(value, promptLimit);
    if (problem) {
      return {
        error: `${field}: ${problem}`,
        status: 400,
        code: "bad_request",
      };
    }
  }
  // The intent comes from a client, so the repository's cap applies to it
  // here as well, whatever the client checked. The cap counts the text, and
  // only the text is kept.
  const description = (revision as { description?: unknown }).description;
  let storedRevision: unknown = revision;
  if (typeof description === "string") {
    const text = description.trim();
    const problem = checkReviewSystemPrompt(text, promptLimit);
    if (problem) {
      return {
        error: `revision.description: ${problem}`,
        status: 400,
        code: "bad_request",
      };
    }
    storedRevision = { ...(revision as object), description: text };
  }
  return { storedRevision, systemPromptAdd, systemPromptOverride };
}

/** The companions travel with the capabilities, so a retry keeps them and a
 * submit without any stores what it always did. Their patches are capped
 * before they are stored, and the cap's warning is kept for the worker. */
function storedCapabilities(body: Record<string, unknown>): string {
  const capabilities = body.capabilities ?? { tools: [] };
  if (body.companions === undefined) return JSON.stringify(capabilities);
  const capped = capCompanionPatches(companionsFromSubmit(body.companions));
  return JSON.stringify({
    ...(capabilities as object),
    companions: capped.companions,
    ...(capped.warnings.length > 0
      ? { companionWarnings: capped.warnings }
      : {}),
  });
}

/** The review and job rows go in one transaction so a failure cannot leave a
 * partially written submission behind: no review with no job, and no queued
 * job whose input row points a retry at a job that never really started. */
function insertReviewAndJob(submission: {
  jobId: string;
  reviewId: string;
  subjectId: string;
  repo: string;
  branch: string;
  queueKey: string;
  requestId: string;
  token: RemoteTokenRow;
  config: ReturnType<typeof readConfig>;
}): void {
  const { jobId, reviewId, subjectId, repo, token } = submission;
  const db = getAppDb();
  db.exec("BEGIN");
  try {
    insertRemoteReview({
      id: reviewId,
      subjectId,
      repo,
      branch: submission.branch,
      tokenId: token.id,
      tokenName: token.name,
      jobId,
      scope: "remote",
      model:
        resolveRepoSettings(submission.config, repo).highModel.value ??
        "unknown",
    });

    insertJob({
      id: jobId,
      type: "remote_review",
      repo,
      queueKey: submission.queueKey,
      args: { subjectId, requestId: submission.requestId, reviewId },
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    // Nothing of this submission survives, so the input row must go too, or a
    // retry with the same request id would find a row whose key is gone and be
    // told byok_key_lost.
    deleteRemoteReviewInput(jobId);
    throw error;
  }
}

export function submitRemoteReview(
  token: RemoteTokenRow,
  body: Record<string, unknown>,
): Submitted | SubmitRefusal {
  const requestId = String(body.requestId);
  const retried = retriedSubmit(token.id, requestId);
  if (retried) return retried;

  const repoRow = findRepoByFullName(String(body.repo));
  if (!repoRow || repoRow.active !== 1) {
    return { error: REPO_UNAVAILABLE, status: 404, code: "repo_unavailable" };
  }

  const byok = submittedByokKey(body);
  if ("error" in byok) return byok;
  const submittedKey = byok.key;
  const billedTo: "server" | "byok" =
    submittedKey !== undefined ? "byok" : "server";

  if (typeof body.branch !== "string") {
    return {
      error: "branch must be a string",
      status: 400,
      code: "bad_request",
    };
  }
  const branch = body.branch;
  const fresh = body.fresh === true;

  // Every check that can refuse the submit comes before anything is changed,
  // so a refused submit leaves the branch's running review and its carry-over
  // as they were.
  const config = readConfig();
  const text = checkSubmittedText(
    body,
    reviewSystemPromptLimit(config.repos?.[repoRow.full_name]),
  );
  if ("error" in text) return text;

  const subject = getOrCreateRemoteSubject(repoRow.full_name, branch, token.id);
  if (fresh) deleteSubjectRevision(subject.id);

  const jobId = crypto.randomUUID();
  const reviewId = crypto.randomUUID();
  const queueKey = remoteQueueKey(repoRow.full_name, branch, token.id);
  supersedeActiveRemoteJobs(queueKey, jobId);

  insertRemoteReviewInput({
    jobId,
    revisionJson: JSON.stringify(text.storedRevision),
    capabilitiesJson: storedCapabilities(body),
    requestId,
    tokenId: token.id,
    billedTo,
    systemPromptAdd: text.systemPromptAdd,
    systemPromptOverride: text.systemPromptOverride,
  });

  // The key is registered only after COMMIT, so it never outlives a failed
  // setup.
  insertReviewAndJob({
    jobId,
    reviewId,
    subjectId: subject.id,
    repo: repoRow.full_name,
    branch,
    queueKey,
    requestId,
    token,
    config,
  });

  // The key is pulled out of the body before anything persists it: it lives
  // only in this process's memory, tied to the job.
  if (billedTo === "byok" && submittedKey !== undefined) {
    registerByokKey(jobId, submittedKey);
  }

  openRemoteSession({
    jobId,
    reviewId,
    tokenId: token.id,
    subjectId: subject.id,
  });

  return { jobId, reviewId };
}

type RemoteInput = NonNullable<ReturnType<typeof getRemoteReviewInput>>;

type RemoteReviewRow = NonNullable<ReturnType<typeof getReviewByJobId>>;

interface RemoteJob {
  reviewId: string;
  subjectId: string | undefined;
  input: RemoteInput;
  review: RemoteReviewRow;
}

/** The job's arguments with the stored input and review row they belong to. */
function readRemoteJob(job: JobRow): RemoteJob {
  const args = JSON.parse(job.args) as {
    reviewId?: string;
    subjectId?: string;
  };
  const reviewId = args.reviewId;
  const subjectId = args.subjectId;
  if (!reviewId) throw new Error("remote review missing reviewId");

  const input = getRemoteReviewInput(job.id);
  if (!input) throw new Error("remote review input missing");

  const review = getReviewByJobId(job.id);
  if (!review) throw new Error("remote review row missing");

  return { reviewId, subjectId, input, review };
}

interface Billing {
  billedTo: "server" | "byok";
  /** The client's key. Unset on the server's key, and when it is gone. */
  byokKey: string | undefined;
}

function chooseBilling(input: RemoteInput, jobId: string): Billing {
  const billedTo = input.billed_to === "byok" ? "byok" : "server";
  const byokKey = billedTo === "byok" ? getByokKey(jobId) : undefined;
  return { billedTo, byokKey };
}

/** A BYOK review runs on the client's key, never the server's. If the key is
 * gone (a restart between submit and run), stop with a typed message instead
 * of silently falling back to the server key. */
function requireKeptKey({ billedTo, byokKey }: Billing): void {
  if (billedTo === "byok" && byokKey === undefined) {
    throw new RemoteReviewError(
      "byok_key_lost",
      "Your key was not kept across a server restart. Submit the review again.",
    );
  }
}

/** The stored revision, companions and tool offer of a submit. */
function readSubmission(input: RemoteInput) {
  const revision = revisionFromSubmitJson(JSON.parse(input.revision_json));
  const caps = JSON.parse(input.capabilities_json) as {
    tools?: { name: string }[];
    companions?: unknown;
    companionWarnings?: CoverageWarning[];
  };
  // The submit already capped the patches. Capping again here keeps a job
  // stored by an older server within the limit too.
  const capped = capCompanionPatches(companionsFromSubmit(caps.companions));
  const companions = {
    companions: capped.companions,
    warnings: [
      ...(Array.isArray(caps.companionWarnings) ? caps.companionWarnings : []),
      ...capped.warnings,
    ],
  };
  // Only the server's known tools. A declared tool never turns codegraph on,
  // whatever it is called.
  const allowed = new Set(
    (caps.tools ?? [])
      .map((tool) => tool.name)
      .filter(
        (name) => typeof name === "string" && REMOTE_KNOWN_TOOL_NAMES.has(name),
      ),
  );
  return { revision, tools: caps.tools, companions, allowed };
}

type Submission = ReturnType<typeof readSubmission>;

function remoteRunOptions(
  job: JobRow,
  input: RemoteInput,
  allowed: Set<string>,
  byokKey: string | undefined,
  log: LogFn,
): Options {
  // Codegraph is on when the client offers a codegraph tool. Search alone does
  // not turn it on.
  const useCodegraph = [...allowed].some(isCodegraphTool);
  const options = reviewOptionsForRepo(
    job.repo,
    useCodegraph,
    byokKey,
    (text) => log("info", text),
  );
  // The client's one-run instructions travel with the job, so a retry keeps
  // them. They apply on top of the server's per-repo prompt.
  options.reviewSystemPromptAdd = input.system_prompt_add ?? undefined;
  options.reviewSystemPromptOverride =
    input.system_prompt_override ?? undefined;
  // A BYOK client brings a key but not models, so a server with no models
  // cannot run its review either.
  if (
    !options.aiToken ||
    options.ai === "none" ||
    !options.lowModel ||
    !options.highModel
  ) {
    throw new Error("server AI is not configured for remote review");
  }
  return options;
}

interface CarryOver {
  previous: CarryPrevious | undefined;
  previousVisible: Set<string> | undefined;
}

/** Adds what the subject's last review left to `extras`, and returns what the
 * recording needs of it. */
async function addCarryOver(
  extras: ReviewExtras,
  repo: string,
  subjectId: string | undefined,
  revision: Submission["revision"],
): Promise<CarryOver> {
  let previousVisible: Set<string> | undefined;
  let previous: CarryPrevious | undefined;
  if (subjectId) {
    const subjectRevision = getSubjectRevision(subjectId);
    // A guide rebuilt after the previous review invalidates its verdicts and
    // its "unchanged" suppression: start fresh so a stale finding cannot mask
    // a new one.
    const guideRebuilt =
      subjectRevision !== undefined &&
      guideRebuiltSince(
        subjectRevision.guide_built_at,
        (await loadGuides(repo)).guideBuiltAt,
      );
    if (subjectRevision && !guideRebuilt) {
      const prevFiles = parseRevisionFiles(subjectRevision);
      const { unchanged } = incrementalDiffPaths(
        revision,
        prevFiles,
        parseVisiblePaths(subjectRevision),
      );
      extras.unchangedPaths = unchanged;
      const storedRows = listCarryableFindingsForReview(
        subjectRevision.review_id,
      );
      previousVisible = parseVisiblePaths(subjectRevision);
      const carryPrevious = (previous = {
        files: prevFiles,
        visiblePaths: previousVisible,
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
        })),
        guideBuiltAt: subjectRevision.guide_built_at,
      });
      const carryItems = classifyCarryItems(
        carryPrevious,
        revision,
        carryPrevious.visiblePaths,
        null,
      );
      extras.carryPrompt = buildCarryPromptSection(carryItems, revision);
    }
  }
  return { previous, previousVisible };
}

/** Adds the tools and companions of the run to `extras`. */
function addRemoteTools(
  extras: ReviewExtras,
  jobId: string,
  { tools, companions, allowed }: Submission,
  signal: AbortSignal,
  log: LogFn,
): void {
  // The client runs codegraph and search in its own checkout. The server runs
  // the MCP servers it has for the repository, as it runs its own extensions.
  // The tools the client declared run on the client, when the server's policy
  // allows them.
  const declared = declaredClientTools(tools, remoteClientToolsPolicy());
  for (const tool of declared.tools) {
    log("info", `client tool offered: ${tool.name}`);
  }
  const bridged = remoteBridgeToolHandlers(jobId, signal, allowed, [
    ...codegraphToolHandlersForBridge(),
    {
      name: SEARCH_NON_CODE,
      tool: SEARCH_NON_CODE_TOOL,
      run: () => "",
    },
  ]);
  extras.tools = {
    kind: "bridge",
    tools: bridged,
    mcp: true,
    clientTools: clientToolSession(jobId, signal, declared),
  };
  if (companions.companions.length > 0) {
    // A companion is searched on the client, in its checkout, through the same
    // bridge call with a `repo` argument.
    const search = bridged.find((tool) => tool.name === SEARCH_NON_CODE);
    extras.companions = {
      list: companions.companions,
      ...(search
        ? {
            search: async (repo: string, args: Record<string, unknown>) =>
              await search.run({ ...args, repo }),
          }
        : {}),
    };
  }
}

/** Runs the model over the submit, with extensions. Spend is added to
 * `costTally` as it happens, so it is known even when this throws. */
async function runSubmittedReview(
  job: JobRow,
  { reviewId, subjectId, input, review }: RemoteJob,
  byokKey: string | undefined,
  costTally: ReturnType<typeof emptyTally>,
  log: LogFn,
  signal: AbortSignal,
) {
  const submission = readSubmission(input);
  const { revision } = submission;
  const options = remoteRunOptions(
    job,
    input,
    submission.allowed,
    byokKey,
    log,
  );

  // The subject's carry-over leaves out what the last run saw, so a file this
  // run drops is sent by the next one.
  const extras: ReviewExtras = { catchesUp: true, signal };
  const carry = await addCarryOver(extras, job.repo, subjectId, revision);
  addRemoteTools(extras, job.id, submission, signal, log);

  const started = performance.now();
  let tokensIn = 0;
  let tokensOut = 0;
  const { review: result, extensions } = await withExtensions(
    remoteContext({
      jobId: job.id,
      repo: job.repo,
      branch: review.branch,
      revision,
      subjectId,
      reviewId,
      signal,
      log: (message) => log("info", message),
    }),
    () =>
      withLogSink(
        (phase, message) => log("info", `[${phase}] ${message}`),
        () =>
          reviewWorkspaceRevision(
            revision,
            options,
            "remote",
            async (response) => {
              tokensIn += response.tokensIn;
              tokensOut += response.tokensOut;
              addResponseCost(costTally, response);
              await recordAiCost(job.repo, "remote_review", response);
            },
            undefined,
            (message) => log("info", message),
            extras,
          ),
      ),
    (reviewed) => reviewResultJson(reviewed, options.reviewBlocking),
  );
  return {
    ...carry,
    revision,
    companionWarnings: submission.companions.warnings,
    unchangedPaths: extras.unchangedPaths,
    options,
    result,
    extensions,
    tokensIn,
    tokensOut,
    started,
  };
}

type RemoteRun = Awaited<ReturnType<typeof runSubmittedReview>>;

/** The findings of a finished run. Throws on an unreadable answer. */
function runFindings(
  { result, revision, previous, options }: RemoteRun,
  log: LogFn,
) {
  // Fails the job, so the client exits with the cause and nothing is carried
  // to the next run.
  assertReadableAnswer(result);

  const parsed = answerFindings(result);
  logParsed(log, parsed, answerUnreadable(result));
  const filesByPath = new Map(
    revision.files.map((file) => [file.path, { patch: file.patch }]),
  );
  // A later round also applies the model's verdicts on the earlier findings,
  // as a local review does. Reading only the new ones dropped a finding the
  // model kept open, for good.
  const visible = new Set(result.visiblePaths);
  return sortResolvedFindings(
    withResolvedReferences(
      previous
        ? resolveCarryOutcomes(
            classifyCarryItems(
              previous,
              revision,
              visible,
              result.guideBuiltAt,
            ),
            revision,
            visible,
            answerVerdicts(result),
            parsed,
          )
        : resolvedFromFirstReview(parsed, filesByPath),
      options.repo,
      result.referenceContext,
    ),
  );
}

type RemoteFindings = ReturnType<typeof runFindings>;

/** Puts the result where the client's sync reads it. */
function publishSyncResult(
  job: JobRow,
  { reviewId, review }: RemoteJob,
  run: RemoteRun,
  findings: RemoteFindings,
  billed: Billing["billedTo"],
  costTally: ReturnType<typeof emptyTally>,
): void {
  const { result, options } = run;
  const blockingMode = reviewBlockingFrom(options.reviewBlocking);

  // The plan ran here, on the patches the client submitted, so the coverage
  // travels back in the result. An older client ignores it.
  const covered = reviewCoverageFields(
    run.revision,
    result.coverage,
    result.warnings,
    run.companionWarnings,
  );
  // Findings on a companion file are shown and never stored for the next
  // round.
  const shown = sortResolvedFindings([
    ...findings,
    ...(result.companionFindings ?? []),
  ]);
  // The client empties each `markdown` unless it asked for them.
  const joined = withExtensionsJson(
    {
      summary: summaryCounts(shown, blockingMode),
      findings: shown.map((row) => toJsonFinding(row, blockingMode)),
      usage: {
        tokensIn: run.tokensIn,
        tokensOut: run.tokensOut,
        ...costUsage(costTally),
        billedTo: billed,
        tools: result.tools,
      },
    },
    run.extensions,
    true,
  );
  setRemoteSyncResult(job.id, {
    subject: {
      repo: job.repo,
      branch: review.branch,
      prNumber: null,
    },
    revision: covered.revision,
    guide: { builtAt: result.guideBuiltAt },
    codegraph: { state: result.codegraphState },
    // The server's repository setting, so a CI runner with no config shows the
    // references the server would.
    references: {
      show: readConfig().repos?.[job.repo]?.reviewReferences === true,
    },
    summary: joined.summary,
    findings: joined.findings,
    warnings: covered.warnings,
    usage: joined.usage,
    extensions: joined.extensions,
    remote: { jobId: job.id, reviewId, clientVersion: VERSION },
  });
}

/** Keeps what the subject's next review carries over. */
function saveNextRound(
  subjectId: string,
  reviewId: string,
  run: RemoteRun,
  findings: RemoteFindings,
): void {
  saveSubjectRevision({
    subjectId,
    reviewId,
    files: run.revision.files,
    visiblePaths: [
      ...visiblePathsToSave(
        run.previousVisible,
        run.unchangedPaths,
        run.result.visiblePaths,
      ),
    ],
    guideBuiltAt: run.result.guideBuiltAt,
  });
  for (const row of findings) {
    insertFinding({
      id: row.id,
      reviewId,
      severity: row.severity,
      path: row.path ?? undefined,
      lineFrom: row.lineFrom ?? undefined,
      lineTo: row.lineTo ?? undefined,
      title: row.title,
      bodyMd: row.bodyMd,
      anchorText: row.anchorText,
      state: row.state,
      closeReason: row.closeReason ?? null,
      referencesJson: JSON.stringify(row.references ?? []),
    });
  }
}

/** Records the outcome, cost and result of a review that ran to its end, and
 * returns the number of findings. */
function recordFinishedReview(
  job: JobRow,
  remote: RemoteJob,
  run: RemoteRun,
  billed: Billing["billedTo"],
  costTally: ReturnType<typeof emptyTally>,
  log: LogFn,
): number {
  const { reviewId, subjectId } = remote;
  const findings = runFindings(run, log);
  const durationMs = Math.round(performance.now() - run.started);
  publishSyncResult(job, remote, run, findings, billed, costTally);
  addExtensionCost(costTally, run.extensions);

  setReviewStatus(reviewId, "done", {
    findings_count: findings.length,
    guide_built_at: run.result.guideBuiltAt,
    duration_ms: durationMs,
    tokens_in: run.tokensIn,
    tokens_out: run.tokensOut,
    billed_to: billed,
    ...costColumns(settle(costTally)),
  });
  if (subjectId) saveNextRound(subjectId, reviewId, run, findings);
  deleteRemoteReviewInput(job.id);
  closeRemoteSession(job.id);
  return findings.length;
}

/** Records a failed or stopped review, with what it spent. */
function recordUnfinishedReview(
  jobId: string,
  reviewId: string,
  status: "aborted" | "failed",
  billedTo: Billing["billedTo"],
  costTally: ReturnType<typeof emptyTally>,
): void {
  setReviewStatus(reviewId, status, {
    billed_to: billedTo,
    ...costColumns(settle(costTally)),
  });
  deleteRemoteReviewInput(jobId);
  closeRemoteSession(jobId);
}

/** The error the job fails with. Only an authentication rejection proves the
 * client's key is bad, so only that becomes `byok_rejected`. A provider
 * outage, a parse error or a local failure must surface as itself rather than
 * telling the user their key was refused. `byok_key_lost` has no key here, so
 * it is not remapped. */
function jobError(
  error: unknown,
  byokKey: string | undefined,
  signal: AbortSignal,
): unknown {
  if (byokKey !== undefined && !signal.aborted && isProviderAuthError(error)) {
    return new RemoteReviewError(
      "byok_rejected",
      "The AI provider rejected your own key.",
    );
  }
  return error;
}

async function runRemoteReviewJob(
  job: JobRow,
  log: LogFn,
  signal: AbortSignal,
): Promise<void> {
  const remote = readRemoteJob(job);
  const { reviewId, input } = remote;

  setReviewStatus(reviewId, "running");
  log("info", `remote review started for ${job.repo}`);

  let completed = false;
  const billing = chooseBilling(input, job.id);
  const { billedTo, byokKey } = billing;
  // Outside the try, so a failed or stopped review still records what it spent.
  const costTally = emptyTally();
  try {
    requireKeptKey(billing);
    const run = await runSubmittedReview(
      job,
      remote,
      byokKey,
      costTally,
      log,
      signal,
    );
    if (signal.aborted) return;
    const count = recordFinishedReview(
      job,
      remote,
      run,
      billedTo,
      costTally,
      log,
    );
    completed = true;
    log("info", `remote review finished (${count} findings)`);
  } catch (error) {
    throw jobError(error, byokKey, signal);
  } finally {
    dropByokKey(job.id);
    if (!completed) {
      // Reached on failure and on the aborted early return above.
      recordUnfinishedReview(
        job.id,
        reviewId,
        signal.aborted ? "aborted" : "failed",
        billedTo,
        costTally,
      );
    }
  }
}

export function registerRemoteReviewHandler(): void {
  registerHandler("remote_review", { run: runRemoteReviewJob });
}
