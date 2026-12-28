/** `--json` for `init` and `sync`: the one document the command prints on
 * stdout, in the same `schemaVersion 1` envelope as `review --json` and the
 * CLI error. Progress stays on stderr. `probe`'s builder is in
 * `src/cli/command_json.ts`.
 */
import type { RunSummary } from "../util/run_summary.ts";
import type { Contradiction, RuleChanges } from "../knowledge/rule_changes.ts";

export type SetupJsonInput = {
  command: "init" | "sync";
  repo: string;
  skillPath: string;
  /** Section keys this run rewrote. Empty when the guide was already current. */
  changed: string[];
  facts: number;
  /** Extracted claims the identifier and path checks left out. */
  droppedClaims: number;
  pullRequests: number;
  commits: number;
  /** Part of the file list could not be read after GitHub truncated it. */
  partial?: boolean;
  /** `kept` when this run could not rebuild the guide and kept the last one. */
  reviewGuide: "detailed" | "single" | "kept" | "skipped";
  validation: { errors: string[]; warnings: string[] };
  /** What happened to `INSTRUCTIONS.md`. `kept` means the AI gave no usable
   * answer and any earlier file stays. */
  instructions?: {
    status: "written" | "kept" | "empty" | "skipped";
    rules: number;
    reason?: string;
    counts?: {
      unsupportedSource: number;
      unknownName: number;
      overCap: number;
    };
  };
  /** The full change lists behind the `[guide]` and `[instructions]` lines,
   * or `null` when there was no earlier `RULES.json`. */
  ruleChanges?: { guide: RuleChanges; instructions: RuleChanges } | null;
  /** Old guide rules a new rule goes against. Left out when there are none. */
  contradicted?: Contradiction[];
  summary: RunSummary;
};

export function buildSetupJson(input: SetupJsonInput): string {
  const { summary } = input;
  return JSON.stringify({
    schemaVersion: 1,
    ok: true,
    command: input.command,
    repo: input.repo,
    skillPath: input.skillPath,
    changed: input.changed,
    facts: input.facts,
    droppedClaims: input.droppedClaims,
    pullRequests: input.pullRequests,
    commits: input.commits,
    ...(input.partial ? { partial: true } : {}),
    reviewGuide: input.reviewGuide,
    validation: input.validation,
    ...(input.instructions ? { instructions: input.instructions } : {}),
    ...(input.ruleChanges !== undefined
      ? { ruleChanges: input.ruleChanges }
      : {}),
    ...(input.contradicted?.length ? { contradicted: input.contradicted } : {}),
    usage: {
      tokensIn: summary.tokensIn,
      tokensOut: summary.tokensOut,
      costUsd: summary.costUsd,
      costNote: summary.costNote ?? null,
    },
    durationMs:
      summary.durationMs === null ? null : Math.round(summary.durationMs),
  });
}
