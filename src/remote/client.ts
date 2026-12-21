import { VERSION } from "../version.ts";
import type { ReviewCliArgs } from "../cli/review_args.ts";
import {
  loadReviewSystemPromptFlags,
  reviewSystemPromptLimitFor,
} from "../cli/review_args.ts";
import { intentRecord, loadIntentFlag } from "../cli/review_intent.ts";
import {
  configGitHubClient,
  loadCompanions,
  localCompanionSearch,
  readCompanionVisibility,
} from "../cli/review_with.ts";
import { COMPANION_MAX_FILES, companionsJson } from "../review/companions.ts";
import { companionSearchTool } from "../pr/companion_tools.ts";
import { COMPANIONS_FEATURE } from "./companions.ts";
import { EXIT_RUNTIME, exitWith } from "../cli/error.ts";
import {
  formatHumanReview,
  humanFindingsFromJson,
  type JsonReviewFinding,
  reviewExitCodeFromJsonFindings,
} from "../cli/review_result.ts";
import { coverageFromResult, warningsFromJson } from "../review/coverage.ts";
import {
  baseUrl,
  die,
  handshakeFailure,
  readApiError,
  remoteFetch,
  remoteFromEnv,
} from "./http.ts";
import { readConfig, writeUserConfig, type ByokPolicy } from "../config.ts";
import { getEnv } from "../util/runtime.ts";
import { stripControlChars } from "../util/sanitize.ts";
import { prepareLocalCodegraph } from "../local/codegraph_prepare.ts";
import { canPrompt } from "../tools/codegraph.ts";
import {
  capabilityTools,
  clientToolsRefusal,
  declareClientMcpTools,
  runRemoteToolCalls,
  runWithHeartbeat,
  toolHandlerMap,
  type RemoteToolCall,
} from "./client_tools.ts";
import { CLIENT_TOOLS_FEATURE } from "./declared_tools.ts";
import { mcpDisabled } from "../tools/mcp_config.ts";
import { emptyMcpSession, startMcpSession } from "../tools/mcp_tools.ts";
import {
  searchNonCodeTool,
  searchOptionsFor,
} from "../tools/search_non_code.ts";
import { toolUsageFromJson } from "../ai/tool_gate.ts";
import { runCommand } from "../pr/checkout.ts";
import { applyExclude, excludeGlobsFor } from "../pr/exclude.ts";
import {
  assertGitQuiet,
  currentBranch,
  detectRemoteRepo,
  gitRoot,
} from "../local/git_ops.ts";
import {
  buildLocalRevision,
  mergeBase,
  resolveBaseRef,
} from "../local/git_revision.ts";
import { withCliLogsToStderr } from "../util/log.ts";
import { printRunSummary, type RunSummary } from "../util/run_summary.ts";
import { emitGithubOutput, neutralizeCommands } from "../cli/review_github.ts";
import { costReasonText, type CostReason } from "../util/cost.ts";
import { setCliInteractive } from "../cli/args.ts";
import {
  splitRemoteResult,
  stripExtensionMarkdowns,
} from "../extensions/render_json.ts";
import { startDeadline } from "./deadline.ts";
import { exitCodeWithExtensions } from "../extensions/report.ts";
import {
  MIN_SERVER_SCHEMA,
  REMOTE_CLI_UPGRADE_COMMAND,
  REMOTE_SCHEMA_VERSION,
} from "./schema.ts";

type HandshakeResponse = {
  schemaVersion: number;
  minClientSchema: number;
  serverVersion: string;
  repo: { fullName: string; defaultBranch: string | null };
  sync: { intervalSeconds: number; timeoutSeconds: number };
  limits: { maxBodyBytes: number };
  /** Additive feature list: a 0.5.0 server never sends this, which
   * is how BYOK gates itself on a server that predates it. */
  features?: string[];
  byok?: { policy: ByokPolicy };
  ai?: { provider: string };
  /** Whether the server offers the tools this client declares. Only a
   * server with the `client-tools` feature sends it. */
  clientTools?: { policy: string };
};

/** The subject of a server's result without an `intent` of its own. */
function withoutIntent(subject: unknown): Record<string, unknown> {
  if (typeof subject !== "object" || subject === null) return {};
  const { intent: _intent, ...rest } = subject as Record<string, unknown>;
  return rest;
}

const LOCAL_BYOK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/** A plain-http, non-local host means the BYOK key travels in the clear.
 * Pulled out as a pure function so the rule is unit-testable
 * without standing up a plain-http fake server. */
export function byokHttpWarning(host: string): string | null {
  const url = new URL(baseUrl(host));
  if (url.protocol !== "http:" || LOCAL_BYOK_HOSTNAMES.has(url.hostname)) {
    return null;
  }
  return (
    `Warning: sending your AI key over plain http to ${url.hostname}. ` +
    "Anyone on the network path can read it."
  );
}

export async function runRemoteReview(
  cli: ReviewCliArgs & { mode: "remote" },
): Promise<void> {
  const config = readConfig();
  // Inline flags win over the saved config for this run only, so a
  // one-off review does not have to be written to disk first.
  const fromEnv = remoteFromEnv();
  const host = cli.remoteHost ?? fromEnv.host ?? config.remoteHost;
  const token = cli.remoteToken ?? fromEnv.token ?? config.remoteToken;
  if (!host || !token) {
    die(
      "remote_not_configured",
      "Remote review is not configured.",
      "co-maintainer config set remote-host https://your-server " +
        "&& co-maintainer config set remote-token <token> " +
        "(or pass --remote-host=... --remote-token=... for one run, or set CM_REMOTE_HOST and CM_REMOTE_TOKEN)",
    );
  }

  // The client's own AI key, used only when this run turns BYOK
  // on. The env var wins so a hosted CI runner can supply it without writing
  // config, mirroring how CM_REMOTE_BYOK_POLICY overrides the server side.
  const byokKey = getEnv("CM_REMOTE_BYOK") ?? config.remoteByok;
  const byokEnabled = cli.remoteByok ?? config.remoteByokDefault ?? false;
  if (byokEnabled && !byokKey) {
    die(
      "remote_byok_not_configured",
      "No BYOK key is set.",
      "co-maintainer config set remote-byok <key>",
    );
  }

  setCliInteractive(!cli.json);
  await withCliLogsToStderr(async () => {
    const reviewStarted = performance.now();
    const root = await gitRoot(process.cwd());
    await assertGitQuiet(root);
    const repo = await detectRemoteRepo(root, cli.repoOverride);
    const branch = await currentBranch(root, cli.branch);
    const intentLoad = await loadIntentFlag(
      cli.intentFile,
      reviewSystemPromptLimitFor(repo),
    );
    const github = configGitHubClient();
    const companions = cli.with?.length
      ? await readCompanionVisibility(
          await loadCompanions(
            cli.with,
            { repo, root },
            undefined,
            undefined,
            github,
          ),
          repo,
          github,
        )
      : [];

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
    // The server cannot see this run's `--exclude`, so the files go out of the
    // submission here and never leave the machine.
    const excludeGlobs = excludeGlobsFor(
      config.repos?.[repo]?.reviewExcludeGlobs,
      cli.exclude,
    );
    const exclusion = applyExclude(
      built.revision.files.map((file) => ({
        filename: file.path,
        previous_filename: file.previousPath ?? undefined,
        file,
      })),
      undefined,
      () => {},
      excludeGlobs,
    );
    if (exclusion.excluded > 0) {
      built.revision.files = exclusion.kept.map(({ file }) => file);
      if (!cli.json) {
        console.log(
          `Excluded: ${exclusion.excluded} ${exclusion.excluded === 1 ? "file" : "files"} by ${excludeGlobs.join(", ")}`,
        );
      }
    }
    if (built.revision.files.length === 0) {
      if (cli.json) {
        console.log(
          JSON.stringify({
            schemaVersion: 1,
            ok: true,
            mode: "remote",
            message: "No changes to review.",
          }),
        );
      } else {
        console.log("No changes to review.");
      }
      exitWith(0);
      // `exitWith` only sets the exit code. Without this return the client
      // went on to submit an empty change, the server refused it, and the
      // run ended with exit 2 after saying there was nothing to review.
      return;
    }

    const handshake = await remoteFetch(host, token, "/api/remote/handshake", {
      method: "POST",
      body: JSON.stringify({
        schemaVersion: REMOTE_SCHEMA_VERSION,
        clientVersion: VERSION,
        repo,
      }),
    });
    if (!handshake.ok) {
      throw await handshakeFailure(handshake, host, repo);
    }
    const hs = (await handshake.json()) as HandshakeResponse;
    if (REMOTE_SCHEMA_VERSION < hs.minClientSchema) {
      die(
        "upgrade_required",
        "This co-maintainer CLI is too old for the server.",
        REMOTE_CLI_UPGRADE_COMMAND,
        4,
      );
    }
    if (hs.schemaVersion < MIN_SERVER_SCHEMA) {
      die(
        "server_too_old",
        "The dashboard server is too old for this CLI.",
        undefined,
        4,
      );
    }

    // Never silently fall back to the server's own key. Each of
    // these is a mismatch between what this run wants and what the server
    // will do, so all four are a hard stop.
    const serverSupportsByok = hs.features?.includes("byok") ?? false;
    if (byokEnabled && !serverSupportsByok) {
      die(
        "remote_byok_unsupported",
        `This server (version ${hs.serverVersion}) does not support your own key.`,
        "Upgrade the server or run without --remote-byok.",
      );
    }
    if (byokEnabled && hs.byok?.policy === "off") {
      die("remote_byok_rejected", "This server does not accept your own key.");
    }
    if (serverSupportsByok && hs.byok?.policy === "require" && !byokEnabled) {
      die(
        "remote_byok_required",
        "This server requires your own key.",
        "co-maintainer review --remote --remote-byok",
      );
    }
    // A server that predates intent would never use the text, so it is not
    // sent, and the run says it went without.
    const serverSupportsIntent = hs.features?.includes("intent") ?? false;
    const intent = serverSupportsIntent ? intentLoad.intent : null;
    const clientWarnings = [...intentLoad.warnings];
    if (intentLoad.intent && !serverSupportsIntent) {
      clientWarnings.push({
        code: "intent_unsupported",
        message: `This server (version ${hs.serverVersion}) does not support an intent, so the review ran without one.`,
      });
    }
    // A server that predates companions would ignore them, so they are not
    // sent, and the run says it went without.
    const serverSupportsCompanions =
      hs.features?.includes(COMPANIONS_FEATURE) ?? false;
    // The server takes at most COMPANION_MAX_FILES files of one companion,
    // so a longer list is cut here and the run says so.
    const sentCompanions = serverSupportsCompanions
      ? companions.map((companion) => {
          if (companion.files.length <= COMPANION_MAX_FILES) return companion;
          clientWarnings.push({
            code: "companion_list_cut",
            message: `The companion ${companion.repo} changed ${companion.files.length} files, over the limit of ${COMPANION_MAX_FILES}, so the server read the first ${COMPANION_MAX_FILES}.`,
          });
          return {
            ...companion,
            files: companion.files.slice(0, COMPANION_MAX_FILES),
          };
        })
      : [];
    if (companions.length > 0 && !serverSupportsCompanions) {
      clientWarnings.push({
        code: "companions_unsupported",
        message: `This server (version ${hs.serverVersion}) does not read companions, so the review ran without them.`,
      });
    }
    const companionOutput = sentCompanions.length
      ? { companions: companionsJson(sentCompanions) }
      : {};
    if (byokEnabled && !cli.json) {
      const warning = byokHttpWarning(host);
      if (warning) console.error(warning);
      console.error(
        `Using your own key with the server's provider: ${hs.ai?.provider ?? "unknown"}.`,
      );
    }

    const hostKey = baseUrl(host);
    const shown = config.remoteNoticeShownFor ?? [];
    if (!shown.includes(hostKey) && !cli.json) {
      console.error(
        "Remote review sends your unpublished diff to the server you configured, " +
          "and the server may ask it to read other files in this repository while " +
          "reviewing. Use a host you trust.",
      );
      await writeUserConfig({
        remoteNoticeShownFor: [...shown, hostKey],
      });
    }

    const codegraphPrep = await prepareLocalCodegraph({
      gitRoot: root,
      enabled: !cli.disableCodegraph,
      allowInstall: cli.allowToolInstall,
      // `--json` must stay machine-readable, `canPrompt` adds TTY and CI.
      interactive: !cli.json && canPrompt(),
    });
    // The client's own MCP servers for this repository become tools it
    // declares, when the server takes them. They run here, and their results
    // stay private on the server.
    const serverSupportsClientTools =
      hs.features?.includes(CLIENT_TOOLS_FEATURE) ?? false;
    const ownServers = mcpDisabled()
      ? undefined
      : config.repos?.[repo]?.mcpServers;
    const clientToolsRefused = clientToolsRefusal(ownServers, {
      version: hs.serverVersion,
      feature: serverSupportsClientTools,
      policy: hs.clientTools?.policy,
    });
    if (clientToolsRefused) clientWarnings.push(clientToolsRefused);
    const clientMcp =
      ownServers && !clientToolsRefused
        ? await startMcpSession(ownServers)
        : emptyMcpSession();
    try {
      const declared = declareClientMcpTools(clientMcp.tools);
      clientWarnings.push(...declared.warnings);
      // The server asks for search the way it asks for codegraph, and the
      // client runs it in this checkout. An older server ignores the name.
      // With companions, a call that names one searches its checkout.
      const search = searchNonCodeTool(root, searchOptionsFor(repo));
      const localTools = toolHandlerMap([
        ...codegraphPrep.tools,
        sentCompanions.length
          ? companionSearchTool(
              search,
              repo,
              sentCompanions,
              localCompanionSearch(sentCompanions),
            )
          : search,
        ...declared.tools,
      ]);
      const capabilities = capabilityTools(
        [...localTools.values()],
        new Set(declared.tools.map((tool) => tool.name)),
        serverSupportsClientTools,
      );

      const requestId = crypto.randomUUID();
      // The review runs on the server, so the server's per-repo cap decides. The
      // client only reads the files and sends them, and the server rejects an
      // over-cap value with a 400.
      const promptFlags = await loadReviewSystemPromptFlags(cli, null);
      const submitBody = {
        schemaVersion: REMOTE_SCHEMA_VERSION,
        requestId,
        repo: hs.repo.fullName,
        branch,
        toBranch: cli.toBranch ?? hs.repo.defaultBranch ?? undefined,
        fresh: cli.fresh,
        revision: {
          title: built.revision.title,
          description: intent?.text ?? built.revision.description,
          baseLabel: built.revision.baseLabel,
          files: built.revision.files,
        },
        capabilities: { tools: capabilities },
        ...(sentCompanions.length
          ? {
              companions: sentCompanions.map((companion) => ({
                repo: companion.repo,
                branch: companion.branch,
                files: companion.files,
                private: companion.private,
              })),
            }
          : {}),
        // Only present when this run turned BYOK on, `byokKey` is
        // known to be set here because of the earlier `byokEnabled` guard.
        ...(byokEnabled ? { byok: { key: byokKey! } } : {}),
        // The client's one-run instructions, when given. The server applies
        // them on top of its own per-repo prompt.
        ...(promptFlags.add !== undefined
          ? { systemPromptAdd: promptFlags.add }
          : {}),
        ...(promptFlags.override !== undefined
          ? { systemPromptOverride: promptFlags.override }
          : {}),
      };
      const serialized = JSON.stringify(submitBody);
      if (serialized.length > hs.limits.maxBodyBytes) {
        die(
          "payload_too_large",
          "Diff is too large for the remote server limit.",
        );
      }

      const submit = await remoteFetch(host, token, "/api/remote/reviews", {
        method: "POST",
        body: serialized,
      });
      if (submit.status !== 202) {
        const why = await readApiError(submit);
        // The user typed the flag, so a refusal of the text names it.
        die(
          "remote_submit_failed",
          intent && /revision\.description/.test(why)
            ? `--intent-file was refused by the server: ${why}`
            : why,
        );
      }
      const { jobId } = (await submit.json()) as { jobId: string };

      let afterLogSeq = 0;
      let toolResults: Awaited<ReturnType<typeof runRemoteToolCalls>> = [];
      let toolCallsRun = 0;
      // Tool calls the server asked for that have not run yet. A sync sent
      // while tools run can bring more, which run next.
      let queuedCalls: RemoteToolCall[] = [];
      // A trustworthy server drives at most a few tool rounds. Cap the total so a
      // malicious one cannot make the client read its tree without limit.
      const MAX_REMOTE_TOOL_CALLS = 200;
      const intervalMs = hs.sync.intervalSeconds * 1000;
      // While tools run, a sync with no results keeps the review alive. It
      // goes at the poll interval, and at least three times per server timeout,
      // so a slow batch is never taken for a client that went away.
      const heartbeatMs = Math.min(
        intervalMs,
        ((hs.sync.timeoutSeconds ?? 10) * 1000) / 3,
      );
      const syncOnce = async (results: typeof toolResults) => {
        const sync = await remoteFetch(
          host,
          token,
          `/api/remote/reviews/${jobId}/sync`,
          {
            method: "POST",
            body: JSON.stringify({
              schemaVersion: REMOTE_SCHEMA_VERSION,
              afterLogSeq,
              toolResults: results,
            }),
          },
        );
        if (!sync.ok) {
          // The run broke, not the command: exit 3, so CI can tell a broken
          // workflow (2) from a run worth retrying.
          die(
            "remote_sync_failed",
            await readApiError(sync),
            undefined,
            EXIT_RUNTIME,
          );
        }
        const payload = (await sync.json()) as {
          status: string;
          toolCalls?: RemoteToolCall[];
          logs: Array<{ seq: number; message: string }>;
          result: Record<string, unknown> | null;
          abort: { reason: string; message: string } | null;
        };
        for (const line of payload.logs ?? []) {
          afterLogSeq = Math.max(afterLogSeq, line.seq);
          if (!cli.json) {
            console.error(
              cli.output === "github"
                ? neutralizeCommands(line.message)
                : stripControlChars(line.message),
            );
          }
        }
        if (payload.toolCalls?.length) queuedCalls.push(...payload.toolCalls);
        return payload;
      };
      // `--timeout-minutes` bounds a pull request review too. The client
      // answers the server's tool calls, so leaving early ends the review:
      // the run fails with exit 3 instead of waiting for the CI job limit.
      const deadline =
        cli.timeoutMinutes === undefined
          ? undefined
          : Date.now() + cli.timeoutMinutes * 60_000;
      const timedOut = (): never =>
        die(
          "remote_timeout",
          `The remote review did not finish within ${cli.timeoutMinutes} minutes.`,
          "Raise --timeout-minutes, or review-timeout-minutes in the action.",
          EXIT_RUNTIME,
        );
      const limit = startDeadline(deadline, timedOut);
      try {
        while (true) {
          limit.check();
          const sent = toolResults;
          toolResults = [];
          const payload = await limit.bounded(syncOnce(sent));
          if (queuedCalls.length) {
            while (queuedCalls.length) {
              const batch = queuedCalls;
              queuedCalls = [];
              toolCallsRun += batch.length;
              if (toolCallsRun > MAX_REMOTE_TOOL_CALLS) {
                die(
                  "remote_tool_calls_exceeded",
                  `the server asked for more than ${MAX_REMOTE_TOOL_CALLS} tool calls`,
                );
              }
              toolResults.push(
                ...(await limit.bounded(
                  runWithHeartbeat(
                    runRemoteToolCalls(batch, localTools),
                    heartbeatMs,
                    async () => {
                      await syncOnce([]);
                    },
                  ),
                )),
              );
            }
            continue;
          }
          if (payload.status === "done" && payload.result) {
            // The client's own MCP servers can stop answering during the review,
            // so their warnings are read once it ended.
            const ownWarnings = [...clientWarnings, ...clientMcp.warnings()];
            const { aiFindings, report: extensions } = splitRemoteResult(
              payload.result,
            );
            const findings = aiFindings as JsonReviewFinding[];
            const run = runFromResult(
              payload.result,
              performance.now() - reviewStarted,
            );
            if (cli.json) {
              console.log(
                JSON.stringify({
                  schemaVersion: 1,
                  ok: true,
                  mode: "remote",
                  ...stripExtensionMarkdowns(
                    payload.result,
                    cli.includeExtensionMarkdowns ?? false,
                  ),
                  // The client knows how the intent came in, so a server cannot
                  // say otherwise.
                  subject: {
                    ...withoutIntent(payload.result.subject),
                    ...(intent ? { intent: intentRecord(intent) } : {}),
                  },
                  ...companionOutput,
                  ...(ownWarnings.length > 0
                    ? {
                        warnings: [
                          ...warningsFromJson(payload.result.warnings),
                          ...ownWarnings,
                        ],
                      }
                    : {}),
                }),
              );
            } else if (cli.output === "github") {
              emitGithubOutput({
                title: `${repo} · ${branch} (remote)`,
                findings: humanFindingsFromJson(findings),
                run,
                coverage: coverageFromResult(payload.result),
                // The server keeps this branch's carry-over, so its next run
                // sends the files this one dropped.
                catchesUp: true,
                extensions,
                intent: intent !== null,
                showReferences: serverShowsReferences(payload.result, repo),
                warnings: [
                  ...warningsFromJson(payload.result.warnings),
                  ...ownWarnings,
                ],
                codegraphState:
                  (
                    payload.result.codegraph as
                      | { state?: "used" | "disabled" | "unavailable" }
                      | undefined
                  )?.state ?? null,
                ...companionOutput,
              });
            } else {
              const resultGuide = payload.result.guide as
                | { builtAt?: string | null }
                | undefined;
              const resultCodegraph = payload.result.codegraph as
                | { state?: "used" | "disabled" | "unavailable" }
                | undefined;
              console.log(
                "\n" +
                  formatHumanReview({
                    title: `co-maintainer review · ${repo} · ${branch} (remote)`,
                    guideBuiltAt: resultGuide?.builtAt ?? null,
                    codegraphState: resultCodegraph?.state ?? null,
                    findings: humanFindingsFromJson(findings),
                    warnings: [
                      ...warningsFromJson(payload.result.warnings),
                      ...ownWarnings,
                    ],
                    coverage: coverageFromResult(payload.result),
                    extensions,
                    intent: intent !== null,
                    showReferences: serverShowsReferences(payload.result, repo),
                    tools: toolUsageFromJson(
                      (payload.result.usage as { tools?: unknown } | undefined)
                        ?.tools,
                    ),
                    ...companionOutput,
                  }) +
                  "\n",
              );
              if (run) printRunSummary(run);
            }
            exitWith(
              exitCodeWithExtensions(
                reviewExitCodeFromJsonFindings(
                  (payload.result.findings ?? []) as JsonReviewFinding[],
                ),
                extensions,
              ),
            );
            // `done` is terminal. Without this return the loop polls `sync` again
            // and, since the server keeps reporting the same finished job, the
            // client reprints the result and re-requests forever.
            return;
          }
          // A newer run of the same branch took over. That is not a failure of
          // this one, the same as a push merged into a newer push.
          if (
            payload.status === "canceled" &&
            payload.abort?.reason === "superseded"
          ) {
            const message = `${stripControlChars(payload.abort.message)} Its result will be on the dashboard.`;
            if (cli.json) {
              console.log(
                JSON.stringify({
                  schemaVersion: 1,
                  ok: true,
                  mode: "remote",
                  message,
                }),
              );
            } else if (cli.output === "github") {
              console.log(`::notice title=co-maintainer::${message}`);
            } else {
              console.log(message);
            }
            exitWith(0);
            return;
          }
          if (payload.status === "failed" || payload.status === "canceled") {
            die(
              stripControlChars(payload.abort?.reason ?? "remote_failed"),
              stripControlChars(
                payload.abort?.message ?? "Remote review did not complete.",
              ),
              undefined,
              EXIT_RUNTIME,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
      } finally {
        limit.clear();
      }
    } finally {
      await clientMcp.stop();
    }
  });
}

/** Whether the output names the rules each finding rests on: the server's
 * setting for the repository. A server older than 0.7.20 does not send it,
 * and then this machine's setting decides, as it always did. */
export function serverShowsReferences(
  result: Record<string, unknown>,
  repo: string,
): boolean {
  const sent = (result.references as { show?: unknown } | undefined)?.show;
  if (typeof sent === "boolean") return sent;
  return readConfig().repos?.[repo]?.reviewReferences === true;
}

/** The cost and time line of a review the server ran, from the usage in its
 * result. Undefined when the server sent no usage. */
export function runFromResult(
  result: Record<string, unknown>,
  durationMs: number,
): RunSummary | undefined {
  const usage = result.usage as
    | {
        tokensIn?: number;
        tokensOut?: number;
        costUsd?: number | null;
        costNote?: CostReason | null;
      }
    | undefined;
  if (!usage) return undefined;
  const known = usage.costUsd !== null && usage.costUsd !== undefined;
  return {
    durationMs,
    tokensIn: usage.tokensIn ?? 0,
    tokensOut: usage.tokensOut ?? 0,
    costUsd: known ? usage.costUsd! : null,
    ...(!known && usage.costNote
      ? { costNote: costReasonText(usage.costNote) }
      : {}),
  };
}
