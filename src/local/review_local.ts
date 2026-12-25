import { recordCliReview } from "../services/cli_review_record.ts";
import { parseArgs } from "../cli/args.ts";
import { readConfig } from "../config.ts";
import {
  filterReviewConfigArgs,
  loadReviewSystemPromptFlags,
  reviewSystemPromptLimitFor,
  type ReviewCliArgs,
} from "../cli/review_args.ts";
import {
  buildLocalReviewJson,
  formatHumanLocalReview,
  humanFindingsFromResolved,
  reviewExitCodeFromResolved,
  type ReviewWarning,
} from "../cli/review_result.ts";
import {
  addAiMetrics,
  clientFor,
  emptyAiMetrics,
  recordAiCost,
  runInitOrRemake,
} from "../services/setup.ts";
import { aiFor } from "../services/review.ts";
import { loadGuides } from "../review/guides.ts";
import { hasGuides, notInitializedError } from "../review/not_initialized.ts";
import { guideRebuiltSince } from "../review/carry_over.ts";
import {
  finishCarryRun,
  type PreviousRun,
  startCarryRun,
  storedFindings,
} from "../cli/review_carry.ts";
import { revisionHash } from "../review/revision.ts";
import { intentRecord, loadIntentFlag } from "../cli/review_intent.ts";
import {
  loadCompanions,
  localCompanionSearch,
  readCompanionVisibility,
} from "../cli/review_with.ts";
import {
  companionRecords,
  companionsChanged,
  companionsJson,
} from "../review/companions.ts";
import { type ReviewExtras, reviewWorkspaceRevision } from "../pr/reviewer.ts";
import { assertReadableAnswer } from "../review/failed_answer.ts";
import { runCommand } from "../pr/checkout.ts";
import {
  log,
  startHeartbeat,
  timed,
  withCliLogsToStderr,
} from "../util/log.ts";
import { printRunSummary, summaryFromMetrics } from "../util/run_summary.ts";
import {
  appendStepSummary,
  emitGithubFailure,
  emitGithubOutput,
} from "../cli/review_github.ts";
import { setCliInteractive } from "../cli/args.ts";
import { prepareLocalCodegraph } from "./codegraph_prepare.ts";
import { canPrompt } from "../tools/codegraph.ts";
import { acquireLocalReviewLock, type LocalReviewLock } from "./review_lock.ts";
import {
  assertGitQuiet,
  currentBranch,
  detectRemoteRepo,
  gitRoot,
  headSha,
  ReviewCliError,
} from "./git_ops.ts";
import { EXIT_RUNTIME, exitWith } from "../errors.ts";
import {
  INIT_LINE,
  isServerless,
  loadPullState,
  loadStateBranch,
  nextPullState,
  previousFromState,
  type PullState,
  pullStatePath,
  serverlessPullNumber,
  STATE_BRANCH,
  writeStateBranch,
} from "./serverless.ts";
import {
  armInterrupt,
  disarmInterrupt,
  interrupted,
} from "../util/interrupt.ts";
import {
  buildLocalRevision,
  mergeBase,
  resolveBaseRef,
} from "./git_revision.ts";
import {
  clearLocalCarry,
  type LocalCarrySnapshot,
  localSubjectId,
  saveLocalCarry,
  tryLoadLocalCarry,
} from "./carry_over_store.ts";
import { costUsage } from "../util/cost.ts";
import { withExtensions } from "../extensions/session.ts";
import { localContext } from "../extensions/contexts.ts";
import { reviewResultJson } from "../extensions/review_result.ts";
import {
  exitCodeWithExtensions,
  type ExtensionReport,
} from "../extensions/report.ts";
import { runSummaryWithExtensions } from "../extensions/render_json.ts";

function fail(error: ReviewCliError, json: boolean): void {
  if (json) {
    console.log(
      JSON.stringify({
        schemaVersion: 1,
        ok: false,
        error: { code: error.code, message: error.message, hint: error.hint },
        exitCode: error.exitCode,
      }),
    );
  } else {
    console.error(error.message);
    if (error.hint) console.error(`Hint: ${error.hint}`);
  }
  // Set the exit code and return, `process.exit` here would assert in libuv on
  // Windows whenever a fetch pool is open.
  exitWith(error.exitCode);
}

/** Ctrl-C stops the review: the lock is released, `--json` gets the one
 * "aborted" document, the exit code is 3, and the armed interrupt aborts the
 * model call in flight so the event loop drains and the process ends. The
 * review checks `interrupted()` before it prints or saves anything, so no
 * second output follows. A second Ctrl-C meets Node's default and ends the
 * process at once, as it does for `review --remote`. */
function installInterruptCleanup(
  releaseSync: () => (() => void) | null,
  json: boolean,
): () => void {
  const controller = armInterrupt();
  const remove = () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      try {
        process.removeListener(signal, onSignal);
      } catch {
        // ignore
      }
    }
  };
  const onSignal = () => {
    remove();
    releaseSync()?.();
    if (json) {
      console.log(
        JSON.stringify({
          schemaVersion: 1,
          ok: false,
          error: {
            code: "aborted",
            message: "Review canceled.",
          },
          exitCode: EXIT_RUNTIME,
        }),
      );
    }
    exitWith(EXIT_RUNTIME);
    controller.abort();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    try {
      process.on(signal, onSignal);
    } catch {
      // unavailable on some platforms
    }
  }
  return () => {
    remove();
    disarmInterrupt();
  };
}

export async function runLocalReview(
  cli: ReviewCliArgs & { mode: "local" },
): Promise<void> {
  const json = cli.json;
  setCliInteractive(!json);
  let lock: LocalReviewLock | null = null;
  const clearInterrupt = installInterruptCleanup(
    () => lock?.releaseSync ?? null,
    json,
  );
  await withCliLogsToStderr(async () => {
    // Set once the model is about to be called, so a review that fails or is
    // stopped after spending money is on the dashboard too.
    let recordFailure: ((reason: string) => Promise<void>) | undefined;
    try {
      const cwd = process.cwd();
      const root = await gitRoot(cwd);
      await assertGitQuiet(root);
      const repo = await detectRemoteRepo(root, cli.repoOverride);
      const branch = await currentBranch(root, cli.branch);
      const options = await parseArgs([
        "review",
        repo,
        ...filterReviewConfigArgs(cli.rawArgs),
      ]);
      options.useCodegraph = cli.disableCodegraph ? false : true;
      const promptFlags = await loadReviewSystemPromptFlags(
        cli,
        reviewSystemPromptLimitFor(repo),
      );
      options.reviewSystemPromptAdd = promptFlags.add;
      options.reviewSystemPromptOverride = promptFlags.override;
      options.reviewExcludeGlobs = cli.exclude;
      const intentLoad = await loadIntentFlag(
        cli.intentFile,
        reviewSystemPromptLimitFor(repo),
      );
      const companions = cli.with?.length
        ? await readCompanionVisibility(
            await loadCompanions(
              cli.with,
              { repo, root },
              undefined,
              undefined,
              clientFor(options),
            ),
            repo,
            clientFor(options),
          )
        : [];

      const serverless = isServerless();
      if (serverless) {
        const names = await loadStateBranch(root, "origin", repo);
        log(
          "serverless",
          names.length
            ? `using the rules from the ${STATE_BRANCH} branch: ${names.join(", ")}`
            : `no ${STATE_BRANCH} branch with review guides`,
        );
      }

      const guides = await loadGuides(repo);
      // Said at the end of the job summary when the review had no guides.
      const footer = serverless && !hasGuides(guides) ? INIT_LINE : undefined;
      if (!serverless && !hasGuides(guides)) {
        // A `ReviewCliError`, so `fail()` below prints it the way local review
        // always has, without the `[error] ` prefix the top level adds.
        const missing = notInitializedError(repo);
        throw new ReviewCliError(
          missing.code,
          missing.message,
          missing.hint,
          missing.exitCode,
        );
      }
      if (cli.remakeBeforeReview) {
        if (options.auth !== "gh") {
          throw new ReviewCliError(
            "usage",
            "Sync before review requires GitHub CLI authentication (`--auth=gh`).",
          );
        }
        await runInitOrRemake({ ...options, command: "remake" });
        if (interrupted()) return;
      }

      const remotes = await runCommand("git", ["remote"], root);
      const remoteName =
        ["upstream", "origin"].find((n) =>
          remotes.stdout
            .split("\n")
            .map((l) => l.trim())
            .includes(n),
        ) ??
        remotes.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)[0]!;
      const base = await resolveBaseRef(
        root,
        remoteName,
        cli.toBranch,
        runCommand,
      );
      const baseSha = await mergeBase(root, base.ref, remoteName, runCommand);
      const built = await buildLocalRevision(
        root,
        baseSha,
        base.label,
        runCommand,
      );
      let revision = built.revision;
      // The intent rides in the revision's description, which a local
      // revision leaves empty, and the prompt's WORKSPACE block carries it.
      if (intentLoad.intent) {
        revision = { ...revision, description: intentLoad.intent.text };
      }
      const warnings: ReviewWarning[] = [
        ...built.warnings.map((w) => ({ code: w.code, message: w.message })),
        ...intentLoad.warnings,
      ];
      if (interrupted()) return;
      if (revision.files.length === 0) {
        if (json) {
          console.log(
            JSON.stringify({
              schemaVersion: 1,
              ok: true,
              mode: "local",
              message: "No changes to review.",
            }),
          );
        } else {
          console.log("No changes to review.");
        }
        if (serverless) {
          appendStepSummary(
            ["## co-maintainer review", "", "No changes to review."]
              .concat(footer ? ["", footer] : [])
              .join("\n"),
          );
        }
        // `exitWith` only sets the code. Without the return the review went
        // on with an empty diff, called the model and printed a second report.
        exitWith(0);
        return;
      }

      const subjectId = localSubjectId(repo, root, branch);
      if (cli.fresh) await clearLocalCarry(repo, root, branch);
      const carryLoad = await tryLoadLocalCarry(repo, root, branch);
      if (carryLoad.unavailable) {
        warnings.push({
          code: "carry_over_unavailable",
          message:
            "Could not read the local carry-over cache. Continuing without prior findings.",
        });
      }
      let previous:
        | (PreviousRun & { companions?: LocalCarrySnapshot["companions"] })
        | null = serverless ? null : carryLoad.data;
      // A runner keeps nothing, so serverless reads the last round of this
      // pull request from the state branch and never from a local cache.
      const pullNumber = serverless ? serverlessPullNumber() : null;
      let pullState: PullState | null = null;
      if (pullNumber !== null && !cli.fresh) {
        pullState = await loadPullState(root, "origin", pullNumber);
        if (pullState) previous = previousFromState(pullState, revision);
      }
      // A guide rebuilt after the last review judged its findings under rules
      // that no longer exist. Rather than let those stale findings mask new
      // ones, start fresh automatically, the same effect as
      // `--fresh`, without making the user remember the flag.
      if (
        previous &&
        guideRebuiltSince(previous.guideBuiltAt, guides.guideBuiltAt)
      ) {
        await clearLocalCarry(repo, root, branch).catch(() => {});
        previous = null;
      }
      // A companion that changed since the last round rechecks every carried
      // finding, even when this repository did not change.
      const companionState = companionRecords(companions);
      const carryRun = startCarryRun(
        previous,
        revision,
        guides.guideBuiltAt,
        previous
          ? companionsChanged(previous.companions, companionState)
          : false,
      );
      // Local carry-over leaves out what the last run saw, so a file this
      // run drops is sent by the next one.
      const extras: ReviewExtras = { ...carryRun.extras, catchesUp: true };
      if (companions.length > 0) {
        extras.companions = {
          list: companions,
          search: localCompanionSearch(companions),
        };
      }

      const sha = await headSha(root);
      const revisionHashBefore = await revisionHash(revision);
      lock = await acquireLocalReviewLock(root);
      const codegraphPrep = await prepareLocalCodegraph({
        gitRoot: root,
        enabled: options.useCodegraph === true,
        allowInstall: cli.allowToolInstall,
        // `--json` output must stay machine-readable, so never prompt then.
        // `canPrompt` adds the TTY and CI checks.
        interactive: !json && canPrompt(),
      });
      // Ctrl-C at the install prompt or during the index: stop before the
      // model call. The handler has released the lock.
      if (interrupted()) return;
      // Search and codegraph read the working tree at the git root. The
      // repository's MCP servers run here too.
      extras.tools = {
        kind: "tree",
        root,
        codegraph: codegraphPrep.tools,
        mcp: !serverless,
      };
      if (serverless) extras.allowNoGuides = true;
      const stopHeartbeat = startHeartbeat("reviewing local changes");
      const started = performance.now();
      const aiMetrics = emptyAiMetrics();
      recordFailure = async (reason) => {
        // A runner has no dashboard to record on.
        if (serverless || aiMetrics.calls === 0) return;
        const durationMs = Math.round(performance.now() - started);
        await recordCliReview({
          kind: "local",
          repo,
          branch,
          headSha: sha,
          model: options.highModel ?? "unknown",
          tokensIn: aiMetrics.tokensIn,
          tokensOut: aiMetrics.tokensOut,
          tally: aiMetrics,
          findings: 0,
          startedAt: new Date(Date.now() - durationMs).toISOString(),
          durationMs,
          failed: reason,
        });
      };
      let response;
      let extensions: ExtensionReport;
      try {
        ({ review: response, extensions } = await withExtensions(
          localContext({
            repo,
            branch,
            root,
            headSha: sha,
            baseSha,
            revision,
            fresh: cli.fresh,
          }),
          () =>
            timed("local review AI", options.logTime, () =>
              reviewWorkspaceRevision(
                revision,
                options,
                sha,
                async (usage) => {
                  addAiMetrics(aiMetrics, usage);
                  await recordAiCost(repo, "review_local", usage);
                },
                aiFor(options),
                (message) => log("review", message),
                extras,
              ),
            ),
          (result) => reviewResultJson(result.text, options.reviewBlocking),
        ));
      } finally {
        // Stopping the heartbeat on the error path too, otherwise the interval
        // keeps the event loop alive and a post-fetch exit never lands.
        stopHeartbeat();
        await lock?.release();
        lock = null;
      }
      // Ctrl-C during the model call: the handler has printed the one output
      // and set the exit code, so nothing is saved or printed after it.
      if (interrupted()) return;
      // Thrown before the carry-over is saved, so the next run reads these
      // files again.
      assertReadableAnswer(response);
      const codegraphState = codegraphPrep.state;
      warnings.push(...response.warnings);

      const { resolved: carried, visiblePaths } = finishCarryRun(
        carryRun,
        revision,
        response,
        options.repo,
      );
      const findingsToStore = storedFindings(carried);
      // Findings on a companion file are shown and never carried.
      const allResolved = [...carried, ...(response.companionFindings ?? [])];

      const afterBuilt = await buildLocalRevision(
        root,
        baseSha,
        base.label,
        runCommand,
      );
      const revisionHashAfter = await revisionHash(afterBuilt.revision);
      if (interrupted()) return;
      if (revisionHashAfter !== revisionHashBefore) {
        warnings.push({
          code: "working_tree_changed",
          message:
            "Files changed while the review was running. Results reflect the state at submit time.",
        });
      }

      try {
        await saveLocalCarry({
          subjectId,
          files: revision.files,
          visiblePaths: [...visiblePaths],
          findings: findingsToStore,
          guideBuiltAt: response.guideBuiltAt,
          ...(companionState.length ? { companions: companionState } : {}),
        });
      } catch {
        warnings.push({
          code: "carry_over_unavailable",
          message: "Could not save local carry-over state for the next review.",
        });
      }

      if (pullNumber !== null) {
        const state = nextPullState({
          previous: pullState,
          headSha: sha,
          guideBuiltAt: response.guideBuiltAt,
          files: revision.files,
          visiblePaths,
          resolved: carried,
        });
        try {
          await writeStateBranch(
            root,
            "origin",
            {
              [pullStatePath(pullNumber)]:
                `${JSON.stringify(state, null, 2)}\n`,
            },
            `State of pull request #${pullNumber}`,
          );
        } catch (error) {
          // The review is done and paid for: it is shown, with the reason.
          warnings.push({
            code: "state_branch_unwritten",
            message: `The finding state was not saved, so the next review cannot label findings. The job needs "contents: write". ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }

      if (interrupted()) return;
      const header = `co-maintainer review · ${repo} · ${branch} → ${base.label}`;
      const durationMs = Math.round(performance.now() - started);
      const usage = {
        tokensIn: aiMetrics.tokensIn,
        tokensOut: aiMetrics.tokensOut,
        ...costUsage(aiMetrics),
        tools: response.tools,
      };
      const run = runSummaryWithExtensions(
        summaryFromMetrics(aiMetrics, performance.now() - started),
        extensions,
      );
      if (json) {
        console.log(
          buildLocalReviewJson({
            repo,
            branch,
            baseLabel: base.label,
            revision,
            guideBuiltAt: response.guideBuiltAt,
            codegraphState,
            codegraphReason: codegraphPrep.reason,
            findings: allResolved,
            warnings,
            usage,
            durationMs,
            reviewBlocking: options.reviewBlocking,
            coverage: response.coverage,
            extensions,
            includeExtensionMarkdowns: cli.includeExtensionMarkdowns,
            intent: intentRecord(intentLoad.intent),
            ...(companions.length
              ? { companions: companionsJson(companions) }
              : {}),
          }),
        );
      } else if (cli.output === "github") {
        emitGithubOutput({
          title: header,
          findings: humanFindingsFromResolved(
            allResolved,
            options.reviewBlocking,
          ),
          run,
          coverage: response.coverage,
          catchesUp: true,
          extensions,
          intent: Boolean(intentLoad.intent),
          showReferences:
            readConfig().repos?.[options.repo]?.reviewReferences === true,
          warnings,
          codegraphState,
          footer,
          labelStates: serverless,
          ...(companions.length
            ? { companions: companionsJson(companions) }
            : {}),
        });
      } else {
        console.log(
          "\n" +
            formatHumanLocalReview(
              header,
              revision,
              response.guideBuiltAt,
              codegraphState,
              allResolved,
              warnings,
              options.reviewBlocking,
              response.coverage,
              extensions,
              Boolean(intentLoad.intent),
              readConfig().repos?.[options.repo]?.reviewReferences === true,
              response.tools,
              companions.length ? companionsJson(companions) : undefined,
            ) +
            "\n",
        );
        printRunSummary(run);
      }
      // On the dashboard too, before the process exits.
      recordFailure = undefined;
      if (!serverless)
        await recordCliReview({
          kind: "local",
          repo,
          branch,
          headSha: sha,
          model: options.highModel ?? "unknown",
          tokensIn: aiMetrics.tokensIn,
          tokensOut: aiMetrics.tokensOut,
          tally: aiMetrics,
          findings: allResolved.length,
          startedAt: new Date(Date.now() - durationMs).toISOString(),
          durationMs,
        });
      exitWith(
        exitCodeWithExtensions(
          reviewExitCodeFromResolved(allResolved, options.reviewBlocking),
          extensions,
        ),
      );
    } catch (error) {
      // After Ctrl-C the aborted model call or sync throws. The handler has
      // already printed the one output and set the exit code.
      if (interrupted()) {
        await recordFailure?.("stopped");
        return;
      }
      await recordFailure?.(
        error instanceof Error ? error.message : String(error),
      );
      // The step goes red, and says why where the findings would be.
      if (isServerless()) {
        emitGithubFailure(
          error instanceof Error ? error.message : String(error),
        );
      }
      if (error instanceof ReviewCliError) {
        fail(error, json);
        return;
      }
      throw error;
    } finally {
      clearInterrupt();
    }
  });
}
