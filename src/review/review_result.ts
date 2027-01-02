import { referenceLine, type ResolvedReference } from "./references.ts";
import { parseFindings, type ParsedFinding } from "../pr/findings.ts";
import { readSuggestion, stripSuggestion } from "../pr/suggestion.ts";
import { stripControlChars } from "../util/sanitize.ts";
import { anchorTextFromPatch, type ResolvedFinding } from "./carry_over.ts";
import {
  DEFAULT_REVIEW_BLOCKING,
  isBlocking,
  type ReviewBlocking,
} from "./blocking.ts";
import type { Revision } from "./revision.ts";
import type { IntentRecord } from "./intent.ts";
import { type CompanionJson, companionsLine } from "./companions.ts";
import {
  coverageLine,
  coverageMissing,
  coverageTruncated,
  fullCoverage,
  type Coverage,
} from "./coverage.ts";
import { humanCopy } from "../services/review_text.ts";
import type { BilledTo, CostReason, CostStatus } from "../util/cost.ts";
import type { ExtensionReport } from "../extensions/report.ts";
import { toolsLine, type ToolUsage } from "../ai/tool_gate.ts";
import { withExtensionsJson } from "../extensions/render_json.ts";
import {
  cliExtensionFooter,
  cliExtensionLines,
  extensionCounts,
} from "../extensions/render_cli.ts";
export type ReviewWarning = { code: string; message: string };

/** The line a review prints, in the terminal and in the job summary, when it
 * was given an intent. */
export const INTENT_LINE = "Intent file: provided";

export type JsonReviewFinding = {
  id: string;
  state: "new" | "open" | "closed";
  closeReason: "fixed" | "file_reverted" | null;
  severity: string;
  blocking: boolean;
  path: string | null;
  lineFrom: number | null;
  lineTo: number | null;
  title: string;
  body: string;
  suggestion: {
    lineFrom: number;
    lineTo: number;
    text: string;
  } | null;
  /** What the finding rests on. Always present, shown in a comment only when
   * the repository turns references on. */
  references: ResolvedReference[];
};

const SEVERITY_RANK: Record<string, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export function isBlockingFinding(
  title: string,
  severity: string,
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): boolean {
  return isBlocking(mode, { severity, text: title });
}

export function resolvedFromFirstReview(
  parsed: ParsedFinding[],
  filesByPath: Map<string, { patch: string }>,
): ResolvedFinding[] {
  return parsed.map((finding) => {
    const file = finding.path ? filesByPath.get(finding.path) : undefined;
    const anchor =
      file && finding.from
        ? anchorTextFromPatch(
            file.patch,
            finding.from,
            finding.to ?? finding.from,
          )
        : null;
    return {
      id: crypto.randomUUID(),
      state: "new",
      path: finding.path,
      lineFrom: finding.from || null,
      lineTo: finding.to || null,
      title: finding.heading || finding.path,
      bodyMd: finding.excerpt,
      anchorText: anchor,
      severity: finding.severity ?? "P2",
      carriedFromId: null,
      firstSeenReviewId: null,
      referenceIds: finding.references ?? [],
    };
  });
}

function compareFindings(a: ResolvedFinding, b: ResolvedFinding): number {
  const stateOrder = { new: 0, open: 1, closed: 2 };
  const ds = stateOrder[a.state] - stateOrder[b.state];
  if (ds !== 0) return ds;
  const sa = SEVERITY_RANK[a.severity] ?? 9;
  const sb = SEVERITY_RANK[b.severity] ?? 9;
  if (sa !== sb) return sa - sb;
  const pa = a.path ?? "";
  const pb = b.path ?? "";
  if (pa !== pb) return pa.localeCompare(pb);
  return (a.lineFrom ?? 0) - (b.lineFrom ?? 0);
}

export function sortResolvedFindings(
  findings: ResolvedFinding[],
): ResolvedFinding[] {
  return [...findings].sort(compareFindings);
}

export function toJsonFinding(
  row: ResolvedFinding,
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): JsonReviewFinding {
  const suggestion = readSuggestion(row.bodyMd);
  return {
    id: row.id,
    state: row.state,
    closeReason: row.closeReason ?? null,
    severity: row.severity,
    blocking: isBlockingFinding(row.title, row.severity, mode),
    path: row.path,
    lineFrom: row.lineFrom,
    lineTo: row.lineTo,
    title: humanCopy(row.title),
    body: humanCopy(stripSuggestion(row.bodyMd)),
    suggestion: suggestion
      ? {
          lineFrom: suggestion.from,
          lineTo: suggestion.to,
          text: suggestion.code,
        }
      : null,
    references: row.references ?? [],
  };
}

export type RevisionJson = {
  files: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  coverage: Coverage;
};

/** File and line counts when there is no `Revision` at hand, as in a pull
 * request review that read GitHub's file list. */
export type DiffStats = { files: number; additions: number; deletions: number };

function statsOf(revision: Revision | DiffStats): DiffStats {
  if (!Array.isArray(revision.files)) return revision as DiffStats;
  let additions = 0;
  let deletions = 0;
  for (const file of revision.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { files: revision.files.length, additions, deletions };
}

/** The `revision` block. Without a coverage, as when no review ran, every
 * file counts as full. */
export function revisionStats(
  revision: Revision | DiffStats,
  coverage?: Coverage,
): RevisionJson {
  const stats = statsOf(revision);
  const covered = coverage ?? fullCoverage(stats.files);
  return {
    ...stats,
    truncated: coverageTruncated(covered),
    coverage: covered,
  };
}

/** The `revision` and `warnings` pair every review result carries: local,
 * CLI PR, remote and push. Warning lists are joined in the order given. */
export function reviewCoverageFields(
  revision: Revision | DiffStats,
  coverage: Coverage | undefined,
  ...warnings: ReviewWarning[][]
): { revision: RevisionJson; warnings: ReviewWarning[] } {
  return {
    revision: revisionStats(revision, coverage),
    warnings: warnings.flat(),
  };
}

export function summaryCounts(
  findings: ResolvedFinding[],
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): {
  new: number;
  open: number;
  closed: number;
  blocking: number;
} {
  let blocking = 0;
  for (const row of findings) {
    if (
      (row.state === "new" || row.state === "open") &&
      isBlockingFinding(row.title, row.severity, mode)
    ) {
      blocking++;
    }
  }
  return {
    new: findings.filter((f) => f.state === "new").length,
    open: findings.filter((f) => f.state === "open").length,
    closed: findings.filter((f) => f.state === "closed").length,
    blocking,
  };
}

export function reviewExitCodeFromResolved(
  findings: ResolvedFinding[],
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): number {
  return summaryCounts(findings, mode).blocking > 0 ? 1 : 0;
}

/** One finding as the human renderer prints it. Local, PR and remote reviews
 * all normalize into this shape before printing, so the three modes cannot
 * drift into different products. */
export type HumanFinding = {
  state: "new" | "open" | "closed";
  severity: string;
  blocking: boolean;
  path: string | null;
  lineFrom: number | null;
  lineTo: number | null;
  title: string;
  body: string;
  suggestion: { lineFrom: number; lineTo: number; text: string } | null;
  /** An extension finding's `[P2 · blocking] · extension: name`. */
  label?: string;
  /** What the finding rests on, printed only with `showReferences`. */
  references?: ResolvedReference[];
};

/** Local and PR findings: blocking is decided here from the configured rule,
 * exactly as the exit code decides it. */
export function humanFindingsFromResolved(
  findings: ResolvedFinding[],
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): HumanFinding[] {
  return findings.map((row) => {
    const suggestion = readSuggestion(row.bodyMd);
    return {
      state: row.state,
      severity: row.severity,
      blocking: isBlockingFinding(row.title, row.severity, mode),
      path: row.path,
      lineFrom: row.lineFrom,
      lineTo: row.lineTo,
      title: humanCopy(row.title),
      body: humanCopy(stripSuggestion(row.bodyMd)).trim(),
      suggestion: suggestion
        ? {
            lineFrom: suggestion.from,
            lineTo: suggestion.to,
            text: suggestion.code,
          }
        : null,
      ...(row.references ? { references: row.references } : {}),
    };
  });
}

/** Remote findings already carry the server's blocking decision, so the label
 * uses that field rather than re-deriving the rule on a client that may not
 * share the server's config. */
export function humanFindingsFromJson(
  findings: JsonReviewFinding[],
): HumanFinding[] {
  return findings.map((row) => ({
    state: row.state,
    severity: row.severity,
    blocking: row.blocking,
    path: row.path,
    lineFrom: row.lineFrom,
    lineTo: row.lineTo,
    title: row.title,
    body: row.body.trim(),
    suggestion: row.suggestion,
    // A server older than references sends none.
    ...(Array.isArray(row.references) ? { references: row.references } : {}),
  }));
}

function humanLocation(row: HumanFinding): string {
  if (!row.path) return row.title;
  if (!row.lineFrom) return row.path;
  const from = row.lineFrom ?? 0;
  const to = row.lineTo ?? from;
  const span = from === to ? `${from}` : `${from}-${to}`;
  return `${row.path}:${span}`;
}

/** The finding heading, as the shared header prints it. A parsed heading is
 * `[P2 · non-blocking] \`path\`: \`symbol\``. The label and the location are
 * already printed beside it, so only the symbol survives. A heading with no
 * symbol leaves nothing: printing the label or the path again would repeat
 * what the line already says. */
export function humanShortTitle(row: HumanFinding): string {
  const withoutLabel = row.title.replace(/^\[P\d\s*·\s*[^\]]*\]\s*/, "");
  const colon = withoutLabel.indexOf(": ");
  const symbol = colon === -1 ? withoutLabel : withoutLabel.slice(colon + 2);
  const clean = symbol.replace(/^`|`$/g, "").trim();
  return clean === "" || clean === row.path ? "" : clean;
}

export function sortHumanFindings(rows: HumanFinding[]): HumanFinding[] {
  const stateOrder = { new: 0, open: 1, closed: 2 };
  return [...rows].sort((a, b) => {
    const ds = stateOrder[a.state] - stateOrder[b.state];
    if (ds !== 0) return ds;
    const sa = SEVERITY_RANK[a.severity] ?? 9;
    const sb = SEVERITY_RANK[b.severity] ?? 9;
    if (sa !== sb) return sa - sb;
    const pa = a.path ?? "";
    const pb = b.path ?? "";
    if (pa !== pb) return pa.localeCompare(pb);
    return (a.lineFrom ?? 0) - (b.lineFrom ?? 0);
  });
}

export type HumanReviewInput = {
  /** Header line: repo, subject and mode. */
  title: string;
  /** Optional `N files · +a −b` fragment, present for a local review. */
  stats?: string;
  guideBuiltAt: string | null;
  /** `null` when the run cannot say (a server older than 0.5.0 sends no
   * codegraph block). A wrong "used" is misleading, so unknown is
   * reported as unknown rather than guessed. */
  codegraphState: "used" | "disabled" | "unavailable" | null;
  findings: HumanFinding[];
  warnings?: ReviewWarning[];
  /** What the model received. Left out by a remote server older than this
   * field, and then no coverage line is printed. */
  coverage?: Coverage;
  /** The extensions' results. Absent or empty prints nothing extra. */
  extensions?: ExtensionReport;
  /** Print each finding's references. On only when the repository turned
   * references on. */
  showReferences?: boolean;
  /** An intent file was given. The line says so and never shows the text. */
  intent?: boolean;
  /** What the review's tools did. A run with no tool call prints nothing. */
  tools?: ToolUsage;
  /** The `--with` companions the review read. */
  companions?: CompanionJson[];
};

/** The title, the meta line, and the intent and companions lines. */
function writeHeader(lines: string[], input: HumanReviewInput): void {
  const guideBit = input.guideBuiltAt
    ? `guide built ${input.guideBuiltAt.slice(0, 10)}`
    : "guide unknown";
  const cgBit =
    input.codegraphState === "used"
      ? "codegraph used"
      : input.codegraphState === "disabled"
        ? "codegraph disabled"
        : input.codegraphState === "unavailable"
          ? "codegraph unavailable"
          : "codegraph unknown";
  const meta = [input.stats, guideBit, cgBit].filter(Boolean).join(" · ");
  lines.push(input.title, meta);
  if (input.intent) lines.push(INTENT_LINE);
  if (input.companions?.length) lines.push(companionsLine(input.companions));
  lines.push("");
}

/** One finding: its heading and, unless it is closed, its body, suggestion
 * and references. */
function writeFinding(
  lines: string[],
  row: HumanFinding,
  bullet: string,
  showReferences: boolean | undefined,
): void {
  const loc = stripControlChars(humanLocation(row));
  const label = `[${row.severity} · ${
    row.blocking ? "blocking" : "non-blocking"
  }]`;
  const short = stripControlChars(humanShortTitle(row));
  const head = `${bullet} ${loc}  ${label}${short ? ` \`${short}\`` : ""}`;
  lines.push(`  ${head}`);
  if (row.state === "closed") return;
  if (row.body) {
    for (const part of row.body.split("\n"))
      lines.push(`    ${stripControlChars(part)}`);
  }
  if (row.suggestion && row.path) {
    const { lineFrom, lineTo, text } = row.suggestion;
    lines.push(
      `    Suggested replacement for ${stripControlChars(row.path)}:${lineFrom}${
        lineTo !== lineFrom ? `-${lineTo}` : ""
      }`,
    );
    lines.push("    ```");
    for (const part of text.split("\n"))
      lines.push(`    ${stripControlChars(part)}`);
    lines.push("    ```");
  }
  if (showReferences && row.references?.length) {
    lines.push(`    References (${row.references.length})`);
    for (const reference of row.references) {
      lines.push(
        `      - ${stripControlChars(referenceLine(reference, false))}`,
      );
    }
  }
}

/** The findings grouped by state, each group ordered by severity. Returns
 * whether any group was written. */
function writeFindingGroups(
  lines: string[],
  sorted: HumanFinding[],
  showReferences: boolean | undefined,
): boolean {
  const groups: Array<{
    label: string;
    state: HumanFinding["state"];
    bullet: string;
  }> = [
    { label: "Closed", state: "closed", bullet: "✓" },
    { label: "Still open", state: "open", bullet: "•" },
    { label: "New", state: "new", bullet: "•" },
  ];
  let any = false;
  for (const group of groups) {
    const rows = sorted.filter((f) => f.state === group.state);
    if (rows.length === 0) continue;
    any = true;
    lines.push(`${group.label} (${rows.length})`);
    for (const row of rows) {
      writeFinding(lines, row, group.bullet, showReferences);
    }
    lines.push("");
  }
  return any;
}

/** The sentence for a review with no finding of its own or an extension's. */
function writeNoFindings(
  lines: string[],
  coverage: Coverage | undefined,
): void {
  // With files the model never received, "no findings" speaks only for
  // the rest.
  lines.push(
    coverage && coverageMissing(coverage) > 0
      ? "No actionable findings in the files reviewed."
      : "No actionable findings.",
  );
  lines.push("");
}

/** The `Extensions` block. Returns whether it was written. */
function writeExtensionFindings(
  lines: string[],
  extensions: ExtensionReport | undefined,
): boolean {
  const extensionLines = extensions ? cliExtensionLines(extensions) : [];
  if (extensionLines.length === 0) return false;
  lines.push(...extensionLines, "");
  return true;
}

/** The counts, the tools and coverage lines, the extensions footer and the
 * warnings. */
function writeClosing(
  lines: string[],
  input: HumanReviewInput,
  sorted: HumanFinding[],
  extensionsShown: boolean,
): void {
  const extra = input.extensions
    ? extensionCounts(input.extensions)
    : { new: 0, open: 0, closed: 0, blocking: 0 };
  const counts = {
    new: sorted.filter((f) => f.state === "new").length + extra.new,
    open: sorted.filter((f) => f.state === "open").length + extra.open,
    closed: sorted.filter((f) => f.state === "closed").length + extra.closed,
    blocking:
      sorted.filter(
        (f) => (f.state === "new" || f.state === "open") && f.blocking,
      ).length + extra.blocking,
  };
  lines.push(
    `Summary: ${counts.new} new · ${counts.open} open · ${counts.closed} closed · ${counts.blocking} blocking`,
  );
  const tools = toolsLine(input.tools);
  if (tools) lines.push(tools);
  const coverage = coverageLine(input.coverage);
  if (coverage) lines.push(coverage);
  if (extensionsShown) {
    lines.push(cliExtensionFooter(input.extensions!));
  }
  if (input.warnings?.length) {
    lines.push("Warnings:");
    // A diff warning can name a file, and a pull request's author chooses
    // file names.
    for (const w of input.warnings) {
      lines.push(`  - ${stripControlChars(w.message)}`);
    }
  }
}

/** The single human-readable review format. Local,
 * PR and remote reviews print this: a header naming the guide build date and
 * the codegraph state, the findings grouped by state, then one summary line.
 *
 * The severity legend and the "ask for more detail" sentence are deliberately
 * absent: a terminal has nobody to ask, and the legend is fixed noise. Both
 * stay in the GitHub comment, which is a different reader. */
export function formatHumanReview(input: HumanReviewInput): string {
  const lines: string[] = [];
  writeHeader(lines, input);
  const sorted = sortHumanFindings(input.findings);
  const any = writeFindingGroups(lines, sorted, input.showReferences);
  if (!any && (input.extensions?.findings.length ?? 0) === 0) {
    writeNoFindings(lines, input.coverage);
  }
  const extensionsShown = writeExtensionFindings(lines, input.extensions);
  writeClosing(lines, input, sorted, extensionsShown);
  return lines.join("\n");
}

/** Local review output: the shared format plus the working-tree file stats. */
export function formatHumanLocalReview(
  header: string,
  revision: Revision,
  guideBuiltAt: string | null,
  codegraphState: "used" | "disabled" | "unavailable",
  findings: ResolvedFinding[],
  warnings: ReviewWarning[],
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
  coverage?: Coverage,
  extensions?: ExtensionReport,
  intent?: boolean,
  showReferences?: boolean,
  tools?: ToolUsage,
  companions?: CompanionJson[],
): string {
  const stats = revisionStats(revision);
  return formatHumanReview({
    title: header,
    stats: `${stats.files} files · +${stats.additions} −${stats.deletions}`,
    guideBuiltAt,
    codegraphState,
    findings: humanFindingsFromResolved(findings, mode),
    warnings,
    coverage,
    extensions,
    intent,
    showReferences,
    tools,
    companions,
  });
}

/** The exit code for a remote review. The server already decided
 * each finding's `blocking` under its own configured rule, so the client
 * trusts that field instead of re-deriving the rule from a title: the client
 * may not even have the same config as the server. */
export function reviewExitCodeFromJsonFindings(
  findings: JsonReviewFinding[],
): number {
  // A finding the carry-over closed (fixed, or its file reverted) no longer
  // blocks, the same rule the summary counts by.
  return findings.some((f) => f.blocking && f.state !== "closed") ? 1 : 0;
}

/** `costUsd` is `null` when the cost is unknown, and `costStatus` and
 * `costNote` say why. */
export type ReviewUsage = {
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  costStatus?: CostStatus;
  costNote?: CostReason | null;
  billedTo?: BilledTo;
  /** What the review's tools did. */
  tools?: ToolUsage;
};

export type LocalReviewJsonInput = {
  repo: string;
  branch: string;
  baseLabel: string;
  revision: Revision;
  guideBuiltAt: string | null;
  codegraphState: "used" | "disabled" | "unavailable";
  codegraphReason: string | null;
  findings: ResolvedFinding[];
  warnings: ReviewWarning[];
  usage: ReviewUsage;
  durationMs: number;
  reviewBlocking?: ReviewBlocking;
  coverage?: Coverage;
  extensions?: ExtensionReport;
  includeExtensionMarkdowns?: boolean;
  /** `subject.intent`: how the intent came in. Left out of the result when
   * none was given, so a review without the flag prints the result it always
   * printed. */
  intent?: IntentRecord | null;
  /** `companions`: the `--with` companions. Left out of the result when none
   * was given. */
  companions?: CompanionJson[];
};

export type PrReviewJsonInput = {
  repo: string;
  prNumber: number;
  markdown: string;
  /** The findings with their `new`, `open` and `closed` state. Without them
   * every finding in `markdown` counts as new. */
  findings?: ResolvedFinding[];
  warnings?: ReviewWarning[];
  guideBuiltAt: string | null;
  codegraphState: "used" | "disabled" | "unavailable";
  codegraphReason: string | null;
  usage: ReviewUsage;
  durationMs: number;
  reviewBlocking?: ReviewBlocking;
  diffStats?: DiffStats;
  coverage?: Coverage;
  extensions?: ExtensionReport;
  includeExtensionMarkdowns?: boolean;
  /** `subject.intent`: how the intent came in. Left out of the result when
   * none was given, so a review without the flag prints the result it always
   * printed. */
  intent?: IntentRecord | null;
  /** `companions`: the `--with` companions. Left out of the result when none
   * was given. */
  companions?: CompanionJson[];
  /** `ignoredFlags`: the local-review flags given and not used, by name.
   * Left out of the result when there are none. */
  ignoredFlags?: string[];
};

/** The review JSON with the extensions joined in, serialised. */
function jsonWithExtensions(
  input: {
    extensions?: ExtensionReport;
    includeExtensionMarkdowns?: boolean;
  },
  doc: Record<string, unknown> & Parameters<typeof withExtensionsJson>[0],
): string {
  return JSON.stringify(
    withExtensionsJson(
      doc,
      input.extensions,
      input.includeExtensionMarkdowns ?? false,
    ),
  );
}

export function buildPrReviewJson(input: PrReviewJsonInput): string {
  const mode = input.reviewBlocking ?? DEFAULT_REVIEW_BLOCKING;
  const findings =
    input.findings ??
    resolvedFromFirstReview(parseFindings(input.markdown), new Map());
  const sorted = sortResolvedFindings(findings);
  const { revision, warnings } = reviewCoverageFields(
    input.diffStats ?? { files: 0, additions: 0, deletions: 0 },
    input.coverage,
    input.warnings ?? [],
  );
  return jsonWithExtensions(input, {
    schemaVersion: 1,
    ok: true,
    mode: "pr",
    subject: {
      repo: input.repo,
      branch: null,
      prNumber: input.prNumber,
      ...(input.intent ? { intent: input.intent } : {}),
    },
    ...(input.companions ? { companions: input.companions } : {}),
    ...(input.ignoredFlags?.length ? { ignoredFlags: input.ignoredFlags } : {}),
    revision,
    guide: { builtAt: input.guideBuiltAt },
    codegraph: {
      state: input.codegraphState,
      reason: input.codegraphReason,
    },
    summary: summaryCounts(findings, mode),
    findings: sorted.map((row) => toJsonFinding(row, mode)),
    warnings,
    usage: input.usage,
    durationMs: input.durationMs,
  });
}

export function buildLocalReviewJson(input: LocalReviewJsonInput): string {
  const mode = input.reviewBlocking ?? DEFAULT_REVIEW_BLOCKING;
  const sorted = sortResolvedFindings(input.findings);
  const { revision, warnings } = reviewCoverageFields(
    input.revision,
    input.coverage,
    input.warnings,
  );
  return jsonWithExtensions(input, {
    schemaVersion: 1,
    ok: true,
    mode: "local",
    subject: {
      repo: input.repo,
      branch: input.branch,
      prNumber: null,
      ...(input.intent ? { intent: input.intent } : {}),
    },
    ...(input.companions ? { companions: input.companions } : {}),
    base: { toBranch: input.baseLabel, label: input.baseLabel },
    revision,
    guide: { builtAt: input.guideBuiltAt },
    codegraph: {
      state: input.codegraphState,
      reason: input.codegraphReason,
    },
    summary: summaryCounts(input.findings, mode),
    findings: sorted.map((row) => toJsonFinding(row, mode)),
    warnings,
    usage: input.usage,
    durationMs: input.durationMs,
  });
}
