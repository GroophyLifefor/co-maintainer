/** `review --output=github`.
 *
 * Findings become GitHub workflow commands (`::error` and `::warning`) so a
 * pull request shows them as annotations, and a markdown table goes to the job
 * summary. This file is pure apart from `appendStepSummary`.
 *
 * A finding's text comes from a model reading an untrusted pull request, so it
 * is never printed raw: the runner reads a workflow command from any line that
 * starts with `::`, and a body that carried such a line could mask a secret or
 * end the step's commands. Every finding is one escaped line, and nothing else
 * from the review is printed to stdout in this mode. */
import { appendFileSync } from "node:fs";
import { stripControlChars } from "../util/sanitize.ts";
import { formatRunSummary, type RunSummary } from "../util/run_summary.ts";
import { type CompanionJson, companionsLine } from "../review/companions.ts";
import {
  coverageLine,
  coverageMissing,
  notReviewedLines,
  type Coverage,
} from "../review/coverage.ts";
import {
  INTENT_LINE,
  humanShortTitle,
  sortHumanFindings,
  type HumanFinding,
} from "../review/review_result.ts";
import type { ExtensionReport } from "../extensions/report.ts";
import {
  extensionHumanFindings,
  jobSummaryWithExtensions,
} from "../extensions/render_actions.ts";

/** GitHub shows at most this many error and this many warning annotations per
 * step and drops the rest without a word. */
export const MAX_ANNOTATIONS_PER_LEVEL = 10;

/** The message part of a workflow command. GitHub's own toolkit escapes exactly
 * these three, and a `:` or `,` here would show as `%3A` and `%2C` in the text. */
export function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** A property value (`file`, `title`) also cannot hold `:` or `,`, which end it. */
export function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/** ` (rule R3)` or ` (rules R3, I1)`: the guide and instruction rules a
 * finding rests on, so a CI annotation names them as the terminal does. */
function rulesNote(row: HumanFinding): string {
  const ids = (row.references ?? []).flatMap((reference) =>
    reference.kind === "rule" || reference.kind === "instruction"
      ? [reference.id]
      : [],
  );
  if (ids.length === 0) return "";
  return ` (${ids.length === 1 ? "rule" : "rules"} ${ids.join(", ")})`;
}

function annotation(row: HumanFinding, showReferences = false): string {
  const properties: string[] = [];
  if (row.path) {
    properties.push(`file=${escapeProperty(row.path)}`);
    const from = row.lineFrom ?? 0;
    if (from > 0) {
      properties.push(`line=${from}`);
      const to = row.lineTo ?? from;
      if (to > from) properties.push(`endLine=${to}`);
    }
  }
  const short = humanShortTitle(row);
  properties.push(
    `title=${escapeProperty(
      row.label
        ? `${row.label}: ${row.title}`
        : short
          ? `${row.severity}: ${short}`
          : `${row.severity} finding`,
    )}`,
  );
  const level = row.blocking ? "error" : "warning";
  const note = showReferences ? rulesNote(row) : "";
  return `::${level} ${properties.join(",")}::${escapeData(`${row.body || row.title}${note}`)}`;
}

function active(findings: HumanFinding[]): HumanFinding[] {
  return sortHumanFindings(findings).filter((row) => row.state !== "closed");
}

/** One warning without a file when the diff plan dropped files, so a pull
 * request shows that part of the change went unreviewed. */
function droppedAnnotation(coverage: Coverage | undefined): string | null {
  const dropped = coverage?.dropped.length ?? 0;
  if (dropped === 0) return null;
  const files = dropped === 1 ? "1 file was" : `${dropped} files were`;
  return `::warning title=co-maintainer::${escapeData(
    `${files} not reviewed because the diff is too large. The job summary lists them.`,
  )}`;
}

/** One workflow command per finding still standing, errors first. A finding
 * that was closed since the last review needs no annotation. The dropped
 * files warning takes one of the warning slots. */
export function githubAnnotations(
  findings: HumanFinding[],
  coverage?: Coverage,
  /** Name each finding's rules, only when the repository turned references
   * on, as the terminal output does. */
  showReferences = false,
): string[] {
  const rows = active(findings);
  const errors = rows.filter((row) => row.blocking);
  const warnings = rows.filter((row) => !row.blocking);
  const dropped = droppedAnnotation(coverage);
  const shown = [
    ...errors.slice(0, MAX_ANNOTATIONS_PER_LEVEL),
    ...warnings.slice(0, MAX_ANNOTATIONS_PER_LEVEL - (dropped ? 1 : 0)),
  ];
  const lines = shown.map((row) => annotation(row, showReferences));
  if (dropped) lines.push(dropped);
  const left = rows.length - shown.length;
  if (left > 0) {
    lines.push(
      `::notice title=co-maintainer::${escapeData(
        `${left} more ${left === 1 ? "finding is" : "findings are"} not annotated, GitHub shows ${MAX_ANNOTATIONS_PER_LEVEL} errors and ${MAX_ANNOTATIONS_PER_LEVEL} warnings per step. The job summary lists all of them.`,
      )}`,
    );
  }
  return lines;
}

/** Markdown for a table cell: nothing the model wrote can become a link, an
 * image, a tag or an extra column. */
function cell(value: string, limit = 300): string {
  const flat = value.replace(/\s+/g, " ").trim();
  const cut = flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
  return cut.replace(/[\\`*_{}[\]<>|]/g, "\\$&");
}

function where(row: HumanFinding): string {
  if (!row.path) return "";
  const from = row.lineFrom ?? 0;
  const to = row.lineTo ?? from;
  const span = from <= 0 ? "" : from === to ? `:${from}` : `:${from}-${to}`;
  return cell(`${row.path}${span}`, 120);
}

export type GithubSummaryInput = {
  /** What was reviewed, for the line under the heading. */
  title: string;
  findings: HumanFinding[];
  /** Cost and time, in the same words the terminal uses. Left out when the run
   * cannot say. */
  run?: RunSummary;
  /** What the model received. Left out by a remote server older than this
   * field. */
  coverage?: Coverage;
  /** Whether this mode's next run covers the files this one dropped, see
   * `coverageWarnings`. */
  catchesUp?: boolean;
  /** The extensions' results. Their findings join the table, and their
   * `markdown` follows the AI part. */
  extensions?: ExtensionReport;
  /** Name each finding's rules in its annotation. On only when the
   * repository turned references on. */
  showReferences?: boolean;
  /** An intent file was given. The summary says so and never shows the text. */
  intent?: boolean;
  /** The `--with` companions the review read. */
  companions?: CompanionJson[];
  /** What the terminal shows above the findings: a stale guide, an MCP
   * server that failed, carry-over trouble. A CI run reads only this
   * output, so it shows them too. */
  warnings?: { code: string; message: string }[];
  /** Whether the review queried the call graph. A local review in CI skips
   * it, and the summary says so instead of looking like the same review. */
  codegraphState?: "used" | "disabled" | "unavailable" | null;
  /** The last line of the summary, after everything else. */
  footer?: string;
  /** Say what became of each earlier finding: the table lists the closed ones
   * too, and an open one reads "still open". Serverless CI turns it on. */
  labelStates?: boolean;
};

export function githubSummary(input: GithubSummaryInput): string {
  const all = [...input.findings, ...extensionHumanFindings(input.extensions)];
  const rows = active(all);
  const closed = all.filter((row) => row.state === "closed").length;
  const blocking = rows.filter((row) => row.blocking).length;
  const lines = ["## co-maintainer review", "", cell(input.title, 200)];
  if (input.intent) lines.push("", INTENT_LINE);
  if (input.companions?.length) {
    lines.push("", cell(companionsLine(input.companions), 1000));
  }
  const listed = input.labelStates
    ? [...rows, ...sortHumanFindings(all).filter((r) => r.state === "closed")]
    : rows;
  const openWord = input.labelStates ? "still open" : "open";
  lines.push("");
  if (listed.length === 0) {
    lines.push(
      input.coverage && coverageMissing(input.coverage) > 0
        ? "No actionable findings in the files reviewed."
        : "No actionable findings.",
    );
  } else {
    lines.push("| Severity | State | Where | Finding |", "|---|---|---|---|");
    for (const row of listed) {
      const short = row.label
        ? `${row.label} ${row.title}`
        : humanShortTitle(row);
      const text = [short, row.body.split("\n")[0] ?? ""]
        .filter(Boolean)
        .join(": ");
      lines.push(
        `| ${cell(row.severity, 10)}${row.blocking && row.state !== "closed" ? " (blocking)" : ""} | ${row.state === "open" ? openWord : stripControlChars(row.state)} | ${where(row)} | ${cell(text || row.title)} |`,
      );
    }
  }
  lines.push(
    "",
    `**Summary:** ${rows.filter((r) => r.state === "new").length} new · ${rows.filter((r) => r.state === "open").length} ${openWord} · ${closed} closed · ${blocking} blocking`,
  );
  const coverage = coverageLine(input.coverage);
  if (coverage) lines.push("", cell(coverage, 200));
  const notReviewed = notReviewedLines(
    input.coverage,
    input.catchesUp ?? false,
    (path) => cell(path, 200),
  );
  if (notReviewed.length > 0) lines.push("", ...notReviewed);
  if (input.codegraphState && input.codegraphState !== "used") {
    lines.push(
      "",
      input.codegraphState === "unavailable"
        ? "Codegraph: not available on this machine, the review ran without the call graph."
        : "Codegraph: off for this review.",
    );
  }
  if (input.warnings?.length) {
    lines.push(
      "",
      "**Warnings**",
      ...input.warnings.map((warning) => `- ${cell(warning.message, 500)}`),
    );
  }
  if (input.run) lines.push("", formatRunSummary(input.run));
  const summary = jobSummaryWithExtensions(lines.join("\n"), input.extensions);
  return input.footer ? `${summary}\n\n${input.footer}` : summary;
}

/** Appends to `$GITHUB_STEP_SUMMARY` when it is set. A summary that cannot be
 * written is reported on stderr and never fails the review. */
export function appendStepSummary(
  markdown: string,
  path: string | undefined = process.env.GITHUB_STEP_SUMMARY,
): void {
  if (!path) return;
  try {
    appendFileSync(path, `${markdown}\n`);
  } catch (error) {
    console.error(`Could not write the job summary: ${String(error)}`);
  }
}

/** The whole `--output=github` output of one finished review. */
export function emitGithubOutput(input: GithubSummaryInput): void {
  // Only an extension finding with a location is annotated. The job summary
  // lists the rest.
  const located = extensionHumanFindings(input.extensions).filter(
    (row) => row.path,
  );
  for (const line of githubAnnotations(
    [...input.findings, ...located],
    input.coverage,
    input.showReferences,
  )) {
    console.log(line);
  }
  // Warnings go to the job summary only. Coverage has its own annotation.
  appendStepSummary(githubSummary(input));
}

/** A review that did not finish: one annotation and the cause in the job
 * summary. The cause can quote a model provider, so it is escaped. */
export function emitGithubFailure(cause: string): void {
  console.log(`::error title=co-maintainer::${escapeData(cause)}`);
  appendStepSummary(
    ["## co-maintainer review", "", `Review failed: ${cell(cause, 500)}`].join(
      "\n",
    ),
  );
}

/** Progress lines that come from somewhere else (the server's job log) are
 * printed on stderr, and the runner reads workflow commands from stderr too.
 * A line that would start one is given a prefix so it stays plain text. */
export function neutralizeCommands(text: string): string {
  // The runner also ends a line at a bare carriage return. Split first so a
  // `\r` still ends a line, then strip any other control characters (ESC/OSC)
  // from each line before neutralising a leading `::` workflow command.
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => stripControlChars(line))
    .map((line) => (line.trimStart().startsWith("::") ? `[log] ${line}` : line))
    .join("\n");
}
