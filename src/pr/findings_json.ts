/** Structured review output.
 *
 * Findings were truncated mid-sentence (`... while \`u`) and split at the
 * wrong offsets, because the model's free-form Markdown was sliced by the
 * fallback parser. The fix is to have the model return JSON and generate the
 * Markdown ourselves, so a finding's boundaries can no longer be guessed from
 * prose. The findings and verdicts of a JSON answer reach every consumer as
 * objects. Markdown is rendered from them only to be shown, and it is read back
 * (`parseFindings`) only for an answer that was not usable JSON.
 */
import type { Json } from "../types.ts";
import type { ParsedFinding } from "./findings.ts";
import type { PreviousVerdict } from "../review/carry_over.ts";
import { referenceIds } from "../review/references.ts";

const SEVERITIES = ["P0", "P1", "P2", "P3"] as const;

/** OpenRouter `response_format` for a review. Providers that ignore it still
 * get the prompt's instruction to return a fenced JSON block. */
export const FINDINGS_JSON_SCHEMA: Json = {
  type: "json_schema",
  json_schema: {
    name: "review_findings",
    strict: false,
    schema: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: [...SEVERITIES] },
              blocking: { type: "boolean" },
              path: { type: "string" },
              lineFrom: { type: "integer" },
              lineTo: { type: "integer" },
              symbol: { type: "string" },
              title: { type: "string" },
              body: { type: "string" },
              suggestion: { type: "string" },
              references: { type: "array", items: { type: "string" } },
            },
            required: ["severity", "path", "lineFrom", "title", "body"],
          },
        },
        previousFindings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              state: { type: "string", enum: ["open", "closed"] },
              path: { type: "string" },
              lineFrom: { type: "integer" },
              lineTo: { type: "integer" },
            },
            required: ["id", "state"],
          },
        },
      },
      required: ["findings"],
    },
  },
};

/** The prompt's contract, kept next to the schema so the two cannot drift. */
export const FINDINGS_JSON_INSTRUCTIONS = `Return a single JSON object, and nothing else, with this shape:
{"findings":[{"severity":"P1","blocking":true,"path":"src/a.ts","lineFrom":42,"lineTo":42,"symbol":"helper()","title":"The helper ignores its argument","body":"One sentence on what is wrong and its impact, then a short evidence paragraph.","suggestion":"the exact replacement lines, or omit this field","references":["R12"]}],"previousFindings":[{"id":"F1","state":"open"}]}

Rules for the JSON:
- "severity" is exactly one of P0, P1, P2, P3. "blocking" is true or false.
- "lineFrom" and "lineTo" are numbers in the new file, copied from the DIFF
  column, never counted from the @@ header. "lineTo" may equal "lineFrom".
- "title" is one sentence naming the defect, without the severity or the path.
- "body" is the explanation. Do not repeat the title, the path, or the location
  line inside it. Our code renders those. Do not add a closing sentence asking
  whether to explain more, and do not use the words Mechanism, Symptom,
  Scenario, Verified, Repro, Options, or Scope as labels.
- "suggestion" holds only the replacement source lines, with their original
  indentation, when the fix replaces the exact lines lineFrom-lineTo in one
  hunk of the same file. Omit it otherwise. Never wrap it in a code fence.
- When a fix needs removed lines, another file, or more than one hunk, omit
  "suggestion".
- A value shown as [redacted:<kind>] is a real secret co-maintainer hid from
  you. Never write one in "suggestion".
- "references" lists what the finding rests on: the bracketed id at the end
  of a guide or repository instruction line (such as R12 or I3),
  "codebase:<section title>" for a CODEBASE CONVENTIONS section, or "system"
  when it rests only on these review instructions. Name only ids you used.
- Return every independently actionable finding, including none: use
  {"findings":[]} when the change is clean. Never invent a finding to fill the
  array.`;

function asNumber(value: unknown): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number)
    ? Math.trunc(number)
    : undefined;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Like {@link asText} but keeps the leading indentation. A suggestion is
 * source lines with their original indentation, so trimming the left edge
 * changes the code it proposes. Only the outer blank lines go. */
function asSource(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/^\s*\n/, "").replace(/\s+$/, "")
    : "";
}

/** Strips a Markdown fence and any prose around the JSON object. */
function extractJson(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return undefined;
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

type JsonFinding = {
  severity?: unknown;
  blocking?: unknown;
  path?: unknown;
  lineFrom?: unknown;
  lineTo?: unknown;
  symbol?: unknown;
  title?: unknown;
  body?: unknown;
  suggestion?: unknown;
  references?: unknown;
};

/** One finding of a usable JSON answer, field by field. Every value comes from
 * the finding's own JSON object. */
export type JsonReviewFinding = {
  severity: (typeof SEVERITIES)[number];
  blocking: boolean;
  path: string;
  from: number;
  to: number;
  symbol: string;
  body: string;
  suggestion: string;
  references: string[];
};

/** A usable JSON answer as objects. Consumers read these, never the Markdown
 * rendered from them: the model's text inside one field cannot reach another
 * finding or a verdict. */
export type JsonReview = {
  findings: JsonReviewFinding[];
  previous: PreviousVerdict[];
};

/** A value that is written on one line of the Markdown. */
function asLine(value: unknown): string {
  return asText(value).replace(/\s*[\r\n]+\s*/g, " ");
}

/** `undefined` for a finding without a path, a title or a line. */
function jsonFinding(raw: JsonFinding): JsonReviewFinding | undefined {
  const path = asLine(raw.path).replace(/^`|`$/g, "");
  const title = asText(raw.title);
  const from = asNumber(raw.lineFrom);
  if (!path || !title || from === undefined || from <= 0) return undefined;
  const severity = asText(raw.severity).toUpperCase();
  const to = asNumber(raw.lineTo) ?? from;
  return {
    severity: SEVERITIES.find((level) => level === severity) ?? "P2",
    blocking: raw.blocking === true,
    path,
    from,
    to: to > 0 ? to : from,
    symbol: asLine(raw.symbol),
    body: asText(raw.body),
    suggestion: asSource(raw.suggestion),
    references: referenceIds(raw.references)
      // One line per finding: a comma or a newline in an id would split it.
      .map((id) => id.replace(/[,\r\n]+/g, " ").trim())
      .filter(Boolean),
  };
}

function jsonVerdict(item: unknown): PreviousVerdict | undefined {
  if (!item || typeof item !== "object") return undefined;
  const value = item as Record<string, unknown>;
  const id = asLine(value.id);
  const state = asText(value.state).toLowerCase();
  if (!id || (state !== "open" && state !== "closed")) return undefined;
  const path = asLine(value.path);
  const from = asNumber(value.lineFrom);
  if (state === "closed" || !path || from === undefined) return { id, state };
  return { id, state, path, from, to: asNumber(value.lineTo) ?? from };
}

/** Reads the structured output. `undefined` means the text was not usable
 * JSON, so the caller falls back to the legacy Markdown parser rather than
 * dropping the review. */
export function reviewFromJson(text: string): JsonReview | undefined {
  const parsed = extractJson(text) as
    | { findings?: unknown; previousFindings?: unknown }
    | undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const raw = Array.isArray(parsed.findings) ? parsed.findings : undefined;
  if (!raw) return undefined;

  const findings = raw
    .map((item) =>
      item && typeof item === "object"
        ? jsonFinding(item as JsonFinding)
        : undefined,
    )
    .filter((item): item is JsonReviewFinding => item !== undefined);

  // A JSON object whose findings were all missing a path or a title is a
  // malformed answer, not a clean review: falling back keeps it visible.
  if (raw.length > 0 && findings.length === 0) return undefined;

  const previous = Array.isArray(parsed.previousFindings)
    ? parsed.previousFindings
    : [];
  return {
    findings,
    previous: previous
      .map(jsonVerdict)
      .filter((item): item is PreviousVerdict => item !== undefined),
  };
}

function span(finding: JsonReviewFinding): string {
  return finding.to === finding.from
    ? `${finding.from}`
    : `${finding.from}-${finding.to}`;
}

function headingOf(finding: JsonReviewFinding): string {
  const impact = finding.blocking ? "blocking" : "non-blocking";
  const symbol = finding.symbol ? `: \`${finding.symbol}\`` : "";
  return `[${finding.severity} · ${impact}] \`${finding.path}\`${symbol}`;
}

/** What stands under the location: the body and the suggestion. */
function excerptOf(finding: JsonReviewFinding): string {
  const lines = [finding.body];
  if (finding.suggestion) {
    lines.push(
      "",
      `Suggestion: \`${finding.path}:${span(finding)}\``,
      "```suggestion",
      finding.suggestion,
      "```",
    );
  }
  return lines.join("\n").trim();
}

export function parsedFinding(finding: JsonReviewFinding): ParsedFinding {
  const excerpt = excerptOf(finding);
  return {
    path: finding.path,
    from: finding.from,
    to: finding.to,
    heading: headingOf(finding),
    excerpt,
    severity: finding.severity,
    blocking: finding.blocking,
    symbol: finding.symbol || undefined,
    summary: excerpt.split(/\r?\n/).find((line) => line.trim()) ?? "",
    ...(finding.references.length ? { references: finding.references } : {}),
  };
}

/** The review as it is shown: in the review body, a comment or the terminal. */
export function reviewMarkdown(review: JsonReview): string {
  const blocks = review.findings.map((finding) =>
    [
      `### ${headingOf(finding)}`,
      `Location: \`${finding.path}:${span(finding)}\``,
      ...(finding.references.length
        ? [`References: ${finding.references.join(", ")}`]
        : []),
      "",
      excerptOf(finding),
    ].join("\n"),
  );
  const parts = ["## Findings", ""];
  parts.push(blocks.length ? blocks.join("\n\n") : "No actionable findings.");
  const verdicts = review.previous.map((verdict) => {
    if (!verdict.path) return `- ${verdict.id}: ${verdict.state}`;
    const to = verdict.to !== verdict.from ? `-${verdict.to}` : "";
    return `- ${verdict.id}: open ${verdict.path}:${verdict.from}${to}`;
  });
  if (verdicts.length) {
    parts.push("", "## Previous findings", "", verdicts.join("\n"));
  }
  return parts.join("\n");
}

export function findingsMarkdownFromJson(text: string): string | undefined {
  const review = reviewFromJson(text);
  return review && reviewMarkdown(review);
}
