/** The text of a review: comment bodies, the review summary and the failure
 * note. Everything here builds its result from its arguments only, so no
 * database, GitHub, file or network access belongs in this file. */
import { closeFences } from "../extensions/render_markdown.ts";
import type { ToolUsage } from "../ai/tool_gate.ts";
import type { ParsedFinding } from "../pr/findings.ts";
import { type Anchor, anchorFor } from "../pr/hunks.ts";
import {
  stripSuggestion,
  suggestionAnchor,
  withoutSuggestionLine,
} from "../pr/suggestion.ts";
import {
  binaryFileLines,
  coverageCounts,
  coverageMissing,
  notApprovedSentence,
  notReviewedLines,
  postedPathSpan,
  type Coverage,
} from "../review/coverage.ts";
import { UNREADABLE_ANSWER_SUMMARY } from "../review/failed_answer.ts";
import { METADATA_LINES, type MetadataLine } from "../review/metadata.ts";
import {
  parseStoredReferences,
  referencesBlock,
} from "../review/references.ts";
import type { FindingRow, JobRow } from "../store/rows.ts";
import type { Json } from "../types.ts";
import { unreadableNote } from "../pr/findings_json.ts";
import { breakMentions } from "../util/mentions.ts";
import { outsideCode, redact } from "../util/redact.ts";
import { VERSION } from "../version.ts";

/** The first words of the single note a failed review leaves on the pull
 * request. The note names no provider error and no retry command: both live
 * on the dashboard the note links to. */
export const REVIEW_FAILED_NOTE_START =
  "co-maintainer couldn't review this push";

/** The failed note is rewritten to this once a retry posts a review. */
export const REVIEWED_NOTE =
  "co-maintainer reviewed this push. The review is below.";

export function humanCopy(text: string): string {
  // The semicolon is prose and always goes. The em dash is left alone here,
  // because this function also sanitizes a finding title.
  // punctuation: code, this cleaner must name the semicolon it removes from AI text
  return outsideCode(redact(text), (prose) => prose.replaceAll(";", "."));
}

export function hasForbiddenCopy(text: string): boolean {
  // punctuation: code, this cleaner must name the semicolon it removes from AI text
  return outsideCode(text, (prose) => prose.replaceAll(";", "")) !== text;
}

export function severityOf(heading: string): string {
  return heading.match(/\bP[0-3]\b/)?.[0] ?? "P2";
}

/** The one note a failed review leaves on the pull request: the short line a
 * maintainer sees and a link to the job on the dashboard, where the provider's
 * own reason is kept. Never the raw provider body, never a retry command. */
/** The paragraph a failed review's note ends with. */
export const SKIP_HINT =
  "To merge without this review, the repository owner can comment `/co-maintainer skip-this-commit`. The next commit is reviewed again. `/co-maintainer skip-this-pr` turns reviews off for this pull request.";

export function failedNoteBody(job: JobRow, origin: string): string {
  return (
    `${REVIEW_FAILED_NOTE_START}. See the error on the dashboard: ` +
    `${origin}/activity/${job.id}\n\n${SKIP_HINT}`
  );
}

export function splitInline(
  findings: ParsedFinding[],
  files: Json[],
): {
  inline: { finding: ParsedFinding; anchor: Anchor; suggestion: boolean }[];
  leftover: ParsedFinding[];
} {
  const patches = new Map(
    files.map((file) => [
      String(file.filename ?? ""),
      String(file.patch ?? ""),
    ]),
  );
  const inline: {
    finding: ParsedFinding;
    anchor: Anchor;
    suggestion: boolean;
  }[] = [];
  const leftover: ParsedFinding[] = [];
  for (const finding of findings) {
    const patch = patches.get(finding.path);
    if (patch === undefined || finding.from <= 0) {
      leftover.push(finding);
      continue;
    }
    const fix = suggestionAnchor(finding, patch);
    const anchor = fix ?? anchorFor(patch, finding.from, finding.to);
    if (anchor) inline.push({ finding, anchor, suggestion: fix !== undefined });
    else leftover.push(finding);
  }
  return { inline, leftover };
}

/** The comments on files GitHub sends no patch for (binary, very large, a pure
 * rename). Their line cannot be checked, and GitHub can refuse a whole review
 * over one of them. */
export function commentsWithoutDiff<T extends { path: string }>(
  comments: T[],
  files: Json[],
): T[] {
  const bare = new Set(
    files
      .filter((file) => !file.patch)
      .map((file) => String(file.filename ?? "")),
  );
  return comments.filter((comment) => bare.has(comment.path));
}

/** The body of a review posted again after GitHub refused it: the comments it
 * could not place, written out under their own heading, and how many. */
export function bodyWithMovedComments(
  body: string,
  comments: { path: string; line: number; body: string }[],
  withoutDiff: boolean,
): string {
  const count = comments.length;
  if (count === 0) return body;
  const entries = comments.map(
    (comment) =>
      `${postedPathSpan(comment.path)} line ${comment.line}\n\n${closeFences(comment.body)}`,
  );
  return [
    body,
    withoutDiff
      ? "#### Comments on files without a diff"
      : "#### Comments GitHub could not place",
    `GitHub refused the review, so ${count} ${count === 1 ? "comment was" : "comments were"} moved here.`,
    ...entries,
  ].join("\n\n");
}

export interface ReviewMetadata {
  /** Findings of a usable answer that had no path or title. */
  unreadableFindings?: number;
  jobId: string;
  model: string;
  durationMs: number;
  /** What the model received, for the coverage line and the not-reviewed
   * list. */
  coverage?: Coverage;
  /** The line counts of the pull request's files, for the rows of the files
   * GitHub sent no diff for. */
  lineCounts?: Map<string, { additions: number; deletions: number }>;
  /** Set when missing files keep this review from approving, so the body
   * says why under the not-reviewed list. */
  withholdsApproval?: boolean;
  /** Whether the next round sends the files this round dropped. */
  catchesUp?: boolean;
  /** What the review's tools did, for the Tools line. */
  tools?: ToolUsage;
  /** The MCP servers the review ran, by name only. */
  mcpServers?: string[];
  /** The `- Companions:` line, `""` or left out without companions. */
  companions?: string;
  /** The files the repository's exclude pattern dropped, for the Excluded
   * line. Left out when it dropped none. */
  excluded?: { count: number; pattern: string };
  /** The files listed as not read because they have no line to read. */
  binaryFiles?: string[];
  /** The pull request has no file with text changes to review. */
  noTextChanges?: boolean;
  /** The model answer could not be read: the review failed. */
  unreadable?: boolean;
  /** The lines the repository's `reviewMetadata` shows. Left out shows every
   * line. */
  shown?: ReadonlySet<MetadataLine>;
  /** What earlier rounds left out and why this round does not approve
   * (`coverageGapBlock`), `""` or left out when nothing is on the record. */
  gaps?: string;
  /** The pull request's page on the dashboard, linked when the review does
   * not approve because something is not covered. `button` when the page
   * offers one review of the whole pull request: the repository reviews only
   * what changed. */
  pageLink?: { url: string; button: boolean };
  /** On a `smart` repository, what this round read and why. */
  scopeNote?: string;
}

/** The line that sends a reader to the pull request's page, where the
 * reasons are listed and, with incremental scope, one review of the whole
 * pull request can start. */
export function pageLinkLine(link: { url: string; button: boolean }): string {
  return link.button
    ? `\n\nThe reasons, and a button that starts one review of the whole pull request, are on [this pull request's page](${link.url}).`
    : `\n\nThe reasons are on [this pull request's page](${link.url}).`;
}

/** `- Tools: 11 calls · MCP: tracker`, or nothing when no tool ran and no
 * MCP server did. Server names only: what a server returned is private. */
export function toolsMetadataLine(
  tools: ToolUsage | undefined,
  mcpServers: string[] = [],
): string {
  const calls = tools?.calls ?? 0;
  if (calls === 0 && mcpServers.length === 0) return "";
  return `- Tools: ${calls} ${calls === 1 ? "call" : "calls"}${
    mcpServers.length ? ` · Review tools MCP: ${mcpServers.join(", ")}` : ""
  }\n`;
}

/** `- Excluded: 12 files matching `^vendor/``. The pattern goes in a safe
 * code span, the same as a path: it is typed by a maintainer but still must
 * not break the Markdown or mention anyone. */
export function excludedMetadataLine(excluded: {
  count: number;
  pattern: string;
}): string {
  const files = excluded.count === 1 ? "1 file" : `${excluded.count} files`;
  return `- Excluded: ${files} matching ${postedPathSpan(excluded.pattern)}\n`;
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function metadataBlock({
  jobId,
  model,
  durationMs,
  coverage,
  tools,
  mcpServers,
  companions,
  excluded,
  shown = new Set(METADATA_LINES),
}: ReviewMetadata): string {
  const line = (name: MetadataLine, text: string) =>
    shown.has(name) ? text : "";
  const lines =
    line("activity", `- Activity: ${jobId}\n`) +
    line("version", `- co-maintainer version: ${VERSION}\n`) +
    line("model", `- Model: ${model}\n`) +
    line("duration", `- Duration: ${formatDuration(durationMs)}\n`) +
    line(
      "coverage",
      coverage ? `- Coverage: ${coverageCounts(coverage)}\n` : "",
    ) +
    line("excluded", excluded ? excludedMetadataLine(excluded) : "") +
    line("tools", toolsMetadataLine(tools, mcpServers)) +
    line("companions", companions ?? "");
  // No line to show, so no block: an empty fold says nothing.
  return lines
    ? `\n\n<details>\n<summary>Metadata</summary>\n\n${lines}</details>`
    : "";
}

const FILES_WITHOUT_A_DIFF_URL =
  "https://docs.co-maintainer.com/docs/review#files-without-a-diff";

/** The files this round never sent to the model, as a list under the
 * findings. Paths are made safe code spans: a path is not prose, the copy
 * guard must not read a semicolon in one as a sentence, and the author's file
 * names must not inject Markdown or mentions. */
function notReviewedBlock(metadata: ReviewMetadata): string {
  const lines = notReviewedLines(
    metadata.coverage,
    metadata.catchesUp ?? false,
    postedPathSpan,
    (path) => {
      const counts = metadata.lineCounts?.get(path);
      return counts ? ` (+${counts.additions} -${counts.deletions})` : "";
    },
  );
  if (lines.length === 0) return "";
  // On the coverage, not the rows: a withheld file can fall past the list cap.
  const exclude = metadata.coverage?.withheld.length
    ? `\n\nGitHub sent no diff for these files. If a file is generated, you can leave it out of review: [Files without a diff](${FILES_WITHOUT_A_DIFF_URL})`
    : "";
  const why =
    metadata.withholdsApproval && metadata.coverage
      ? `\n\n${notApprovedSentence(coverageMissing(metadata.coverage))}`
      : "";
  return `\n\n${lines.join("\n")}${exclude}${why}`;
}

function binaryBlock(metadata: ReviewMetadata): string {
  const lines = binaryFileLines(metadata.binaryFiles ?? [], postedPathSpan);
  return lines.length ? `\n\n${lines.join("\n")}` : "";
}

/** What a review with no finding says it found, by what it could read. */
function noFindingsSentence(
  metadata: ReviewMetadata,
  missingFiles: boolean,
): string {
  if (metadata.noTextChanges) return "No text changes to review.";
  return missingFiles
    ? "No actionable findings in the files reviewed."
    : "No actionable findings.";
}

/** A finding an earlier round reported that this round still finds, with the
 * commit that first found it when known. */
export type StillOpenFinding = { finding: ParsedFinding; since?: string };

function summaryLine(finding: ParsedFinding, since?: string): string {
  const title = humanCopy(finding.heading || finding.path);
  const summary = humanCopy(
    finding.summary ??
      finding.excerpt.split(/\r?\n/).find((line) => line.trim()) ??
      "",
  );
  const first = since ? ` (first found in ${since.slice(0, 7)})` : "";
  // The whole line at once: a backtick in the title can pair with one in the
  // summary.
  const line = breakMentions(`- ${title}${summary ? `: ${summary}` : ""}`);
  // A file-level finding has no inline comment, so its text is shown here.
  const rest =
    finding.path && finding.from <= 0
      ? humanCopy(stripSuggestion(finding.excerpt))
          .split(/\r?\n/)
          .slice(1)
          .join("\n")
          .trim()
      : "";
  const under = rest
    ? `\n\n${breakMentions(rest).replace(/^(?=.)/gm, "  ")}\n`
    : "";
  return `${line}${first}${under}`;
}

/** Short summary on the review itself, one line per open finding, split
 * into what this round found and what earlier rounds found that still
 * holds, so a repeat never reads as a new problem. */
export function reviewBody(
  findings: ParsedFinding[],
  metadata: ReviewMetadata,
  stillOpen: StillOpenFinding[] = [],
): string {
  const notReviewed = notReviewedBlock(metadata);
  const notRead = `${notReviewed}${binaryBlock(metadata)}${metadata.gaps ?? ""}${
    metadata.pageLink ? pageLinkLine(metadata.pageLink) : ""
  }`;
  const scope = metadata.scopeNote ? `\n\n${metadata.scopeNote}` : "";
  const footer = `${scope}${metadataBlock(metadata)}`;
  const failed = metadata.unreadable ? UNREADABLE_ANSWER_SUMMARY : "";
  const unread = metadata.unreadableFindings
    ? `\n\n${unreadableNote(metadata.unreadableFindings)}`
    : "";
  if (findings.length === 0 && stillOpen.length === 0) {
    if (failed) return `${failed}${notRead}${footer}`;
    const none = noFindingsSentence(metadata, notReviewed !== "");
    return `${none}${unread}${notRead}${footer}`;
  }
  const lines: string[] = failed ? [failed, ""] : [];
  lines.push("Review summary");
  if (findings.length) {
    lines.push("", `New (${findings.length})`);
    for (const finding of findings) lines.push(summaryLine(finding));
  }
  if (stillOpen.length) {
    lines.push("", `Still open (${stillOpen.length})`);
    for (const { finding, since } of stillOpen) {
      lines.push(summaryLine(finding, since));
    }
  }
  return lines.join("\n") + unread + notRead + footer;
}

/** The collapsed references block of a stored finding, or `""`. */
export function referencesText(row: FindingRow): string {
  return referencesBlock(parseStoredReferences(row.references_json));
}

export function inlineCommentBody(
  finding: ParsedFinding,
  suggestion = false,
  references = "",
): string {
  const body = inlineCommentText(finding, suggestion);
  return references ? `${body}\n\n${references}` : body;
}

function inlineCommentText(finding: ParsedFinding, suggestion = false): string {
  const heading = humanCopy(finding.heading);
  const excerpt = humanCopy(
    suggestion
      ? withoutSuggestionLine(finding.excerpt)
      : stripSuggestion(finding.excerpt),
  );
  const marker = `${finding.path}:${finding.from}`;
  const at = excerpt.indexOf(marker);
  const rest =
    at >= 0 ? excerpt.slice(at + marker.length).trim() : excerpt.trim();
  return breakMentions(rest ? `${heading}\n\n${rest}` : heading);
}

export function rowFinding(row: FindingRow): ParsedFinding {
  return {
    path: row.path ?? "",
    from: row.line_from ?? 0,
    to: row.line_to ?? row.line_from ?? 0,
    heading: row.title,
    excerpt: row.body_md,
  };
}

export function sameBody(a: string, b: string): boolean {
  // Comments posted before mentions were broken still match.
  const clean = (text: string) =>
    text
      .replace(/\r\n/g, "\n")
      // Also the one after an `@` written as an entity.
      .replaceAll(String.fromCharCode(0x200b), "")
      .trim();
  return clean(a) === clean(b);
}

/** Whether a posted comment already says what this finding says. The comment
 * may have gone out with its suggestion block, so both forms count. */
export function repeatsComment(row: FindingRow, posted: string): boolean {
  const finding = rowFinding(row);
  // With and without references too, so turning the setting on or off does
  // not post every open finding again.
  const references = referencesText(row);
  return [false, true].some(
    (suggestion) =>
      sameBody(posted, inlineCommentBody(finding, suggestion)) ||
      (references !== "" &&
        sameBody(posted, inlineCommentBody(finding, suggestion, references))),
  );
}
