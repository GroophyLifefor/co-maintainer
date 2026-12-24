import { clientFor } from "../../services/setup.ts";
import {
  ACTIVE_DAYS,
  estimateOrg,
  type OrgEstimate,
  type RepoCost,
} from "../../services/org_estimate.ts";
import { costReason } from "../../ai/estimate.ts";
import { money } from "../../services/probe_render.ts";
import { log, startHeartbeat, withCliLogsToStderr } from "../../util/log.ts";
import type { Options } from "../../types.ts";

export async function runEstimate(options: Options): Promise<void> {
  // With `--json` stdout carries the one document, so progress moves to stderr.
  if (options.json) await withCliLogsToStderr(() => estimate(options));
  else await estimate(options);
}

async function estimate(options: Options): Promise<void> {
  const started = performance.now();
  const stopHeartbeat = startHeartbeat("estimating organisation");
  let result: OrgEstimate;
  try {
    result = await estimateOrg(clientFor(options), {
      org: options.org!,
      all: options.all === true,
      ai: options.ai,
      lowModel: options.lowModel,
      highModel: options.highModel,
      ghConcurrent: options.ghConcurrent,
      aiConcurrent: options.aiConcurrent,
      logTime: options.logTime,
      log: (message) => log("estimate", message),
    });
  } finally {
    stopHeartbeat();
  }
  const durationMs = Math.round(performance.now() - started);
  console.log(
    options.json
      ? orgEstimateJson(result, durationMs)
      : "\n" + renderOrgEstimate(result, durationMs),
  );
}

/** Why there is no dollar figure, or the range. */
function costNote(result: OrgEstimate): string {
  const { usd } = result.cost;
  if (usd) return `${money(usd[0])}-${money(usd[1])}`;
  if (!result.repositories.selected) return money(0);
  return costReason(
    result.models.ai,
    result.pricesUnavailable,
    Boolean(result.models.low && result.models.high),
  );
}

export function orgEstimateJson(
  result: OrgEstimate,
  durationMs: number,
): string {
  const { pricesUnavailable: _, cost, ...rest } = result;
  return JSON.stringify({
    schemaVersion: 1,
    ok: true,
    command: "estimate",
    ...rest,
    cost: { ...cost, note: costNote(result) },
    durationMs,
  });
}

const number = (value: number) => Math.round(value).toLocaleString("en-US");

function size(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** One repository's point estimate: the middle of its range. */
function perRepo(cost: Omit<RepoCost, "repo">): string {
  const tokens = (cost.tokensIn[0] + cost.tokensIn[1]) / 2;
  const out = (cost.tokensOut[0] + cost.tokensOut[1]) / 2;
  const text = `${number(tokens + out)} tokens`;
  return cost.usd ? `${money((cost.usd[0] + cost.usd[1]) / 2)}, ${text}` : text;
}

export function renderOrgEstimate(
  result: OrgEstimate,
  durationMs: number,
): string {
  const { repositories, basis, models, cost } = result;
  const lines = [
    `Organisation ${result.org}`,
    `  Repositories: ${number(repositories.total)} total, ${number(repositories.active)} active (a pull request opened in the last ${ACTIVE_DAYS} days)`,
    `  Selected: ${number(repositories.selected)} (${result.selection === "all" ? "every repository" : "active repositories, --all selects every one"})`,
    `  Code size: ${size(result.codeBytes)} in the selected repositories`,
    `  Models: ${models.low && models.high ? `${models.ai}, low ${models.low}, high ${models.high}` : "none set"}`,
    `  Estimated init cost: ${costNote(result)}`,
    `  Tokens: ${number(cost.tokensIn[0])}-${number(cost.tokensIn[1])} in, ${number(cost.tokensOut[0])}-${number(cost.tokensOut[1])} out`,
  ];
  if (basis.mean) {
    lines.push(
      "",
      basis.method === "sample"
        ? `Basis: a random sample of ${basis.repositories.length + basis.failed.length} of ${number(repositories.selected)} repositories, scaled to all of them`
        : "Basis: each selected repository",
      `  Mean per repository: ${perRepo(basis.mean)}`,
      `  Lowest: ${perRepo(basis.lowest!)} (${basis.lowest!.repo})`,
      `  Highest: ${perRepo(basis.highest!)} (${basis.highest!.repo})`,
      "  Estimated repositories:",
      ...basis.repositories.map((repo) => `    ${repo.repo}: ${perRepo(repo)}`),
    );
  }
  if (basis.failed.length) {
    lines.push(
      "  Could not be estimated, so the mean stands in for them:",
      ...basis.failed.map((repo) => `    ${repo.repo}: ${repo.error}`),
    );
  }
  lines.push("", `Took ${(durationMs / 1_000).toFixed(1)}s`);
  return lines.join("\n");
}
