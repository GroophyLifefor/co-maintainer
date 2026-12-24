export type Span = {
  path: string;
  from: number;
  to: number;
};

export type ParsedFinding = Span & {
  heading: string;
  excerpt: string;
  severity?: string;
  blocking?: boolean;
  symbol?: string;
  summary?: string;
  /** The ids from the finding's `References:` line, as the model wrote them.
   * Missing when the line is absent. */
  references?: string[];
};

/** `path:line` or `path:from-to` inside free text. A segment may hold
 * `[ ] + @` and dots, as route and package folders do. */
const FILE_LINE =
  /(?<path>(?:[\w.@+[\]-]+\/)*[\w.@+[\]-]+):(?<from>\d+)(?:-(?<to>\d+))?/g;
/** A `Location:` line that holds one `path:line` and nothing else. The whole
 * token is the path, so no file name is too unusual for it. */
const LOCATION_LINE =
  /^\s*(?:Location|File)\s*:\s*`?(?<path>[^`\s:]+):(?<from>\d+)(?:-(?<to>\d+))?`?\s*$/im;
/** Files without an extension that free text may name without a folder. */
const BARE_NAMES =
  /^(?:Dockerfile|Containerfile|Makefile|Procfile|Gemfile|Rakefile|Jenkinsfile|Vagrantfile|LICENSE|NOTICE|CODEOWNERS)$/;

/** The path a match in free text names, or undefined when it reads as an
 * ordinary word before a number, such as `node:24`. */
function textPath(matched: string): string | undefined {
  let path = matched;
  // `[src/a.ts:10]` wraps the location, it is not part of the file name.
  while (
    path.startsWith("[") &&
    path.split("[").length > path.split("]").length
  )
    path = path.slice(1);
  const named =
    path.includes("/") || /\.[A-Za-z0-9]+$/.test(path) || BARE_NAMES.test(path);
  return named ? path : undefined;
}

function textLocations(text: string): (Span & { index: number })[] {
  return [...text.matchAll(FILE_LINE)].flatMap((match) => {
    const path = textPath(match.groups!.path!);
    if (!path) return [];
    const from = Number(match.groups!.from);
    const to = Number(match.groups!.to ?? from);
    return [{ path, from, to, index: match.index }];
  });
}

/** The finding heading: `[P2 · non-blocking] \`path\`: \`symbol\``. The model
 * sometimes leaves the symbol off, so the symbol is optional: an unrecognised
 * heading used to send every finding down the fallback path, which is what
 * produced the truncated and shifted output. The separator may also sit
 * directly against the path (`\`src/a.ts\`: \`helper()\``), which is how the
 * model usually writes it. */
const NEW_HEADING =
  /^\[(?<severity>P[0-3])\s*·\s*(?<impact>blocking|non-blocking)\]\s+(?<path>.+?)(?:\s*:\s*(?<symbol>.+))?$/;

/** `No actionable findings` alone on its line, with any punctuation or
 * Markdown emphasis around it. */
const NO_FINDINGS_LINE =
  /^[^\p{L}\p{N}\n]*No actionable findings[^\p{L}\p{N}\n]*$/imu;

function uncode(value: string): string {
  return value.trim().replace(/^`|`$/g, "").trim();
}

function location(block: string): Span | undefined {
  const exact = LOCATION_LINE.exec(block)?.groups;
  if (exact) {
    const from = Number(exact.from);
    return { path: exact.path!, from, to: Number(exact.to ?? from) };
  }
  const match = block.match(/^\s*(?:Location|File)\s*:\s*`?(.+?)`?\s*$/im);
  const found = textLocations(match?.[1] ?? block)[0];
  return found && { path: found.path, from: found.from, to: found.to };
}

/** The `References:` line, only right under the Location line where
 * `findingMarkdown` writes it, so a body sentence starting with the same word
 * is never taken. */
const REFERENCES_LINE =
  /^(\s*(?:Location|File)\s*:[^\n]*)\n\s*References\s*:\s*([^\n]+?)\s*$/im;

function references(block: string): string[] | undefined {
  const match = REFERENCES_LINE.exec(block);
  if (!match) return undefined;
  return match[2]
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function bodyWithoutLocation(block: string): string {
  return block
    .replace(REFERENCES_LINE, "$1")
    .replace(/^\s*(?:Location|File)\s*:\s*`?.+?`?\s*$/im, "")
    .trim();
}

function newFinding(header: string, block: string): ParsedFinding | undefined {
  const meta = NEW_HEADING.exec(header);
  if (!meta?.groups) return undefined;
  const at = location(block);
  if (!at) return undefined;
  const path = uncode(meta.groups.path);
  const symbol = uncode(meta.groups.symbol ?? "");
  const severity = meta.groups.severity;
  const impact = meta.groups.impact;
  const excerpt = bodyWithoutLocation(block);
  const summary = excerpt.split(/\r?\n/).find((line) => line.trim()) ?? "";
  return {
    ...at,
    // The Location line is authoritative for the path. The heading only names
    // it, and may omit the symbol entirely.
    path: at.path || path,
    heading: symbol
      ? `[${severity} · ${impact}] \`${path}\`: \`${symbol}\``
      : `[${severity} · ${impact}] \`${path}\``,
    excerpt,
    severity,
    blocking: impact === "blocking",
    symbol: symbol || undefined,
    summary,
    ...(() => {
      const ids = references(block);
      return ids ? { references: ids } : {};
    })(),
  };
}

export function parseFindings(markdown: string): ParsedFinding[] {
  const previousHeading = markdown.search(/^## Previous findings\b/im);
  const withoutVerdicts =
    previousHeading === -1 ? markdown : markdown.slice(0, previousHeading);
  const findingsHeading = withoutVerdicts.search(/^## Findings\b/m);
  const body =
    findingsHeading === -1
      ? withoutVerdicts
      : withoutVerdicts.slice(findingsHeading);
  // The empty answer counts only in a section without a finding: inside a
  // finding, or inside a sentence, the phrase is just text.
  if (!/^###/m.test(body) && NO_FINDINGS_LINE.test(body)) return [];

  const findings: ParsedFinding[] = [];
  const headings = [...body.matchAll(/^###\s+(.+)$/gm)];
  for (let index = 0; index < headings.length; index++) {
    const current = headings[index];
    const start = (current.index ?? 0) + current[0].length;
    const end = headings[index + 1]?.index ?? body.length;
    const parsed = newFinding(current[1].trim(), body.slice(start, end));
    if (parsed) findings.push(parsed);
  }
  if (findings.length > 0) return findings;

  const seen = new Set<string>();
  for (const { path, from, to, index: at } of textLocations(body)) {
    const lineStart = body.lastIndexOf("\n", at) + 1;
    if (/^\s*Suggestion\s*:/.test(body.slice(lineStart, at))) continue;
    const key = `${path}:${from}-${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const headingStart = body.lastIndexOf("\n###", at);
    const headingLine =
      headingStart >= 0
        ? body.slice(headingStart, body.indexOf("\n", headingStart + 1)).trim()
        : "";
    findings.push({
      path,
      from,
      to,
      heading: headingLine.replace(/^###\s*/, ""),
      excerpt: body.slice(Math.max(0, at - 80), at + 200).trim(),
    });
  }
  return findings;
}
