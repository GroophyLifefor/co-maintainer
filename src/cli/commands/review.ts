import { recordCliReview } from "../../services/cli_review_record.ts";
import { parseReviewArgs, type ReviewCliArgs } from "../review_args.ts";
import { readConfig } from "../../config.ts";
import { setCliInteractive } from "../args.ts";
import {
  addAiMetrics,
  emptyAiMetrics,
  recordAiCost,
} from "../../services/setup.ts";
import { costUsage } from "../../util/cost.ts";
import { costLabel } from "../../util/run_summary.ts";
import { reviewPullRequest } from "../../pr/reviewer.ts";
import { assertReadableAnswer } from "../../review/failed_answer.ts";
import { GhClient } from "../../github/gh.ts";
import {
  log,
  startHeartbeat,
  timed,
  withCliLogsToStderr,
} from "../../util/log.ts";
import type { Options } from "../../types.ts";
import { runLocalReview } from "../../local/review_local.ts";
import { runForkReview } from "../../local/fork_review.ts";
import { isServerless } from "../../local/serverless.ts";
import { getEnv } from "../../util/runtime.ts";
import { runRemoteReview } from "../../remote/client.ts";
import { runRemotePushReview } from "../../remote/push_client.ts";
import { reviewExitCode } from "../review_output.ts";
import {
  buildPrReviewJson,
  reviewExitCodeFromResolved,
} from "../../review/review_result.ts";
import { intentRecord, type IntentLoad } from "../review_intent.ts";
import {
  type PrReviewCompanions,
  prReviewCompanions,
} from "../review_pr_companions.ts";
import {
  companionRecords,
  type CompanionJson,
} from "../../review/companions.ts";
import { type PrCarry, startPrCarry } from "../pr_carry.ts";
import { exitWith } from "../error.ts";
import { printRunSummary, summaryFromMetrics } from "../../util/run_summary.ts";
import { emitGithubOutput } from "../review_github.ts";
import {
  formatHumanReview,
  humanFindingsFromResolved,
} from "../../review/review_result.ts";
import {
  withExtensions,
  type WithExtensions,
} from "../../extensions/session.ts";
import { cliPrContext } from "../../extensions/contexts.ts";
import { reviewResultJson } from "../../extensions/review_result.ts";
import { exitCodeWithExtensions } from "../../extensions/report.ts";
import { runSummaryWithExtensions } from "../../extensions/render_json.ts";

export async function runReviewFromCli(args: string[]): Promise<void> {
  const parsed = await parseReviewArgs(args);
  if (parsed.mode === "local") {
    // Stage two of the serverless Action's fork review has no checkout.
    if (isServerless() && getEnv("CM_FORK_ARTIFACT")) {
      await runForkReview(parsed.rawArgs);
      return;
    }
    await runLocalReview(parsed);
    return;
  }
  if (parsed.mode === "remote") {
    if (parsed.range) await runRemotePushReview(parsed);
    else await runRemoteReview(parsed);
    return;
  }
  await runReviewPr(parsed.options, parsed);
}

export async function runReview(options: Options): Promise<void> {
  await runReviewPr(options, {
    json: false,
    output: undefined,
    disableCodegraph: false,
    allowToolInstall: false,
    remakeBeforeReview: false,
    fresh: false,
    includeExtensionMarkdowns: false,
  });
}

type PrReviewCli = Pick<
  ReviewCliArgs,
  | "json"
  | "disableCodegraph"
  | "allowToolInstall"
  | "remakeBeforeReview"
  | "output"
  | "fresh"
  | "includeExtensionMarkdowns"
  | "with"
> & { intentLoad?: IntentLoad; ignoredFlags?: string[] };

/** What one run keeps from its start: the clocks and what the model cost. */
type PrRun = {
  operationStarted: number;
  startedAt: string;
  aiMetrics: ReturnType<typeof emptyAiMetrics>;
};

type PrEngineReview = WithExtensions<
  Awaited<ReturnType<typeof reviewPullRequest>>
>;

async function runReviewPr(options: Options, cli: PrReviewCli): Promise<void> {
  setCliInteractive(!cli.json);
  await withCliLogsToStderr(async () => {
    const run: PrRun = {
      operationStarted: performance.now(),
      startedAt: new Date().toISOString(),
      aiMetrics: emptyAiMetrics(),
    };
    const stopHeartbeat = startHeartbeat("reviewing pull request");
    let recorded = false;
    try {
      const { client, companionRead } = await readPrCompanionsViaGh(
        options,
        cli.with,
      );
      const carry = await startCarry(client, options, cli, companionRead);
      const reviewed = await reviewPrWithExtensions(
        client,
        options,
        carry,
        companionRead,
        run,
      );
      const report = await buildPrReport(
        cli,
        reviewed,
        carry,
        companionRead,
        run,
      );
      printPrReport(options, cli, report, run);
      // On the dashboard too, before the process exits.
      recorded = true;
      await recordAndExit(options, cli, report, run);
    } catch (error) {
      if (!recorded) await recordFailedReview(options, run, error);
      throw error;
    } finally {
      // A heartbeat left running on the error path keeps the event loop alive
      // forever, so the process would never drain and the exit code would never
      // be applied.
      stopHeartbeat();
    }
  });
}

/** Stops a run that is not signed in through gh, then reads the companions. */
async function readPrCompanionsViaGh(
  options: Options,
  withFlags: PrReviewCli["with"],
): Promise<{ client: GhClient; companionRead: PrReviewCompanions }> {
  if (options.auth !== "gh") {
    throw new Error("review supports gh authentication only");
  }
  log("review", `reading PR #${options.prNumber} in ${options.repo} via gh`);
  const client = new GhClient(options.debug);
  // The `--with` checkouts and the companion pull requests the
  // repository's `companions` setting allows.
  const companionRead = await prReviewCompanions(client, options, withFlags);
  return { client, companionRead };
}

function startCarry(
  client: GhClient,
  options: Options,
  cli: PrReviewCli,
  companionRead: PrReviewCompanions,
): Promise<PrCarry> {
  return startPrCarry(
    client,
    options,
    cli.fresh,
    (message) => log("review", message),
    companionRecords(companionRead.list),
  );
}

/** The model review with its extensions around it. */
function reviewPrWithExtensions(
  client: GhClient,
  options: Options,
  carry: PrCarry,
  companionRead: PrReviewCompanions,
  run: PrRun,
): Promise<PrEngineReview> {
  const companions = companionRead.list;
  return withExtensions(
    cliPrContext({
      client,
      repo: options.repo,
      prNumber: options.prNumber!,
      prefetched: carry.extras.prefetched,
    }),
    () =>
      timed("review GitHub collection and AI", options.logTime, () =>
        reviewPullRequest(
          client,
          options,
          async (response) => {
            addAiMetrics(run.aiMetrics, response);
            await recordAiCost(options.repo, "review_pull_request", response);
          },
          undefined,
          undefined,
          // Progress lines reach the CLI, including the "diff only" notice
          // when the repository could not be cloned.
          (message) => log("review", message),
          // The stored run leaves out what it saw, so the next run sends
          // the files this one dropped.
          {
            ...carry.extras,
            catchesUp: true,
            ...(companions.length
              ? {
                  companions: {
                    list: companions,
                    search: companionRead.search,
                  },
                }
              : {}),
          },
        ),
      ),
    (review) => reviewResultJson(review, options.reviewBlocking),
  );
}

/** What the outputs, the dashboard and the exit code read. Saves the
 * carry-over on the way, unless the answer could not be read. */
async function buildPrReport(
  cli: PrReviewCli,
  { review: result, extensions }: PrEngineReview,
  carry: PrCarry,
  companionRead: PrReviewCompanions,
  run: PrRun,
) {
  const durationMs = Math.round(performance.now() - run.operationStarted);
  const usage = {
    tokensIn: run.aiMetrics.tokensIn,
    tokensOut: run.aiMetrics.tokensOut,
    ...costUsage(run.aiMetrics),
    tools: result.tools,
  };
  // Before the carry-over is saved, so the next run reads these files again.
  assertReadableAnswer(result);
  // The engine reports the codegraph state it actually reached, instead of
  // the old `useCodegraph ? "used" : "disabled"` that claimed "used" while
  // stderr said codegraph was missing.
  const codegraphState = result.codegraphState;
  // Findings on a companion file are shown and never carried.
  const resolved = [
    ...(await carry.finish(result)),
    ...(result.companionFindings ?? []),
  ];
  const intent = cli.intentLoad?.intent ?? null;
  const warnings = [
    ...carry.warnings,
    ...(cli.intentLoad?.warnings ?? []),
    ...companionRead.warnings,
    ...result.warnings,
  ];
  const companionJson: { companions?: CompanionJson[] } = companionRead.json
    ? { companions: companionRead.json }
    : {};
  return {
    result,
    extensions,
    durationMs,
    usage,
    codegraphState,
    resolved,
    intent,
    warnings,
    companionJson,
  };
}

type PrReport = Awaited<ReturnType<typeof buildPrReport>>;

function printPrReport(
  options: Options,
  cli: PrReviewCli,
  report: PrReport,
  run: PrRun,
): void {
  if (cli.json) printPrJson(options, cli, report);
  else if (cli.output === "github") printPrGithub(options, report, run);
  else printPrHuman(options, report, run);
}

function printPrJson(
  options: Options,
  cli: PrReviewCli,
  report: PrReport,
): void {
  const { result } = report;
  console.log(
    buildPrReviewJson({
      repo: options.repo,
      prNumber: options.prNumber!,
      markdown: result.text,
      findings: report.resolved,
      warnings: report.warnings,
      guideBuiltAt: result.guideBuiltAt,
      codegraphState: report.codegraphState,
      codegraphReason: null,
      usage: report.usage,
      durationMs: report.durationMs,
      reviewBlocking: options.reviewBlocking,
      diffStats: result.diffStats,
      coverage: result.coverage,
      extensions: report.extensions,
      includeExtensionMarkdowns: cli.includeExtensionMarkdowns,
      intent: intentRecord(report.intent),
      ignoredFlags: cli.ignoredFlags,
      ...report.companionJson,
    }),
  );
}

function printPrGithub(options: Options, report: PrReport, run: PrRun): void {
  emitGithubOutput({
    title: `${options.repo} · PR #${options.prNumber}`,
    findings: humanFindingsFromResolved(
      report.resolved,
      options.reviewBlocking,
    ),
    run: runSummaryWithExtensions(
      summaryFromMetrics(
        run.aiMetrics,
        performance.now() - run.operationStarted,
      ),
      report.extensions,
    ),
    coverage: report.result.coverage,
    catchesUp: true,
    extensions: report.extensions,
    intent: report.intent !== null,
    showReferences:
      readConfig().repos?.[options.repo]?.reviewReferences === true,
    warnings: report.warnings,
    codegraphState: report.codegraphState,
    ...report.companionJson,
  });
}

function printPrHuman(options: Options, report: PrReport, run: PrRun): void {
  const { aiMetrics, operationStarted } = run;
  // One presentation layer for local, PR and remote reviews.
  console.log(
    "\n" +
      formatHumanReview({
        title: `co-maintainer review · ${options.repo} · PR #${options.prNumber}`,
        guideBuiltAt: report.result.guideBuiltAt,
        codegraphState: report.codegraphState,
        findings: humanFindingsFromResolved(
          report.resolved,
          options.reviewBlocking,
        ),
        warnings: report.warnings,
        coverage: report.result.coverage,
        extensions: report.extensions,
        intent: report.intent !== null,
        showReferences:
          readConfig().repos?.[options.repo]?.reviewReferences === true,
        tools: report.result.tools,
        ...report.companionJson,
      }) +
      "\n",
  );
  printRunSummary(
    runSummaryWithExtensions(
      summaryFromMetrics(aiMetrics, performance.now() - operationStarted),
      report.extensions,
    ),
  );
  if (options.logTime) {
    log(
      "time",
      `AI total · calls=${aiMetrics.calls} · input=${aiMetrics.tokensIn} tokens · output=${aiMetrics.tokensOut} tokens · cost=${costLabel(
        aiMetrics,
      )}`,
    );
    console.error(
      `[time] total review · ${((performance.now() - operationStarted) / 1000).toFixed(2)}s`,
    );
  }
}

function recordPrReview(
  options: Options,
  run: PrRun,
  findings: number,
  failed?: string,
): Promise<void> {
  return recordCliReview({
    kind: "cli_pr",
    repo: options.repo,
    prNumber: options.prNumber,
    model: options.highModel ?? "unknown",
    tokensIn: run.aiMetrics.tokensIn,
    tokensOut: run.aiMetrics.tokensOut,
    tally: run.aiMetrics,
    findings,
    startedAt: run.startedAt,
    durationMs: Math.round(performance.now() - run.operationStarted),
    failed,
  });
}

/** Records the review, then sets the exit code a CI gate reads. */
async function recordAndExit(
  options: Options,
  cli: PrReviewCli,
  { result, resolved, extensions }: PrReport,
  run: PrRun,
): Promise<void> {
  await recordPrReview(options, run, resolved.length);
  // A blocking finding carried over from an earlier run still blocks, so
  // the resolved rows decide as well as the model's own text.
  exitWith(
    exitCodeWithExtensions(
      cli.json
        ? reviewExitCodeFromResolved(resolved, options.reviewBlocking)
        : Math.max(
            reviewExitCode(result, options.reviewBlocking),
            reviewExitCodeFromResolved(resolved, options.reviewBlocking),
          ),
      extensions,
    ),
  );
}

/** A failed review that already spent money is on the dashboard too. */
async function recordFailedReview(
  options: Options,
  run: PrRun,
  error: unknown,
): Promise<void> {
  if (run.aiMetrics.calls === 0) return;
  await recordPrReview(
    options,
    run,
    0,
    error instanceof Error ? error.message : String(error),
  );
}
