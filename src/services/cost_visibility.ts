/** Takes what a repository cost out of what is sent to a user who may not see
 * it (`cost.view`): review rows, totals, job arguments and log lines. Each
 * returns its input unchanged when the cost may be seen. */
import type { ExtensionReport } from "../extensions/report.ts";
import type { CostTotals } from "../store/reviews.ts";
import type { JobLogRow, JobRow } from "../store/rows.ts";
import { seesCost } from "../util/repo_scope.ts";

const TOTAL_KEYS = [
  "cost",
  "knownCount",
  "unknownCount",
  "byokUsd",
  "byokKnownCount",
  "byokUnknownCount",
] as const satisfies readonly (keyof CostTotals)[];

function without<T extends object>(row: T, keys: readonly string[]): T {
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const key of keys) delete copy[key];
  return copy as T;
}

export function totalsFor<T extends CostTotals>(repo: string, totals: T): T {
  return seesCost(repo) ? totals : without(totals, TOTAL_KEYS);
}

export function reviewFor<T extends object>(repo: string, review: T): T {
  return seesCost(repo)
    ? review
    : without(review, ["cost", "cost_status", "cost_note"]);
}

export function extensionsFor(
  repo: string,
  report: ExtensionReport,
): ExtensionReport {
  if (seesCost(repo)) return report;
  return {
    ...report,
    results: report.results.map((result) =>
      result.usage
        ? { ...result, usage: without(result.usage, ["costUsd"]) }
        : result,
    ),
  };
}

/** A job's arguments hold what it has spent and what it was expected to. */
export function jobFor<T extends JobRow | undefined>(job: T): T {
  if (!job || seesCost(job.repo)) return job;
  let args: unknown;
  try {
    args = JSON.parse(job.args || "null");
  } catch {
    return { ...job, args: "{}" };
  }
  if (!args || typeof args !== "object") return job;
  const kept = without(args as Record<string, unknown>, ["cost", "spent"]);
  if (typeof kept.estimate === "number") delete kept.estimate;
  else if (kept.estimate && typeof kept.estimate === "object") {
    kept.estimate = without(kept.estimate, ["usd"]);
  }
  return { ...job, args: JSON.stringify(kept) };
}

/** The two lines that name a cost: a job's AI total (`cost=`) and the run
 * summary it ends with (`util/run_summary.ts`). */
export function logMessageWithoutCost(message: string): string {
  return message.replace(
    / · (cost=\S+|cost unknown( \(.*\))?$|\$\d+\.\d{4}$)/g,
    "",
  );
}

export function logsFor(repo: string, logs: JobLogRow[]): JobLogRow[] {
  if (seesCost(repo)) return logs;
  return logs.map((line) => ({
    ...line,
    message: logMessageWithoutCost(line.message),
  }));
}
