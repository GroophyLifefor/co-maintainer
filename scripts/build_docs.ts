/**
 * Build static HTML docs under docs/ from docs/md/*.md
 * Run: npm run docs:build
 *
 * Layout for co-maintainer.com:
 *   docs/index.html          a redirect to the getting started page
 *   docs/<page>.html         for a page of co-maintainer.com (SITE_PAGES), a
 *                            redirect to it
 *   docs/docs/<slug>.html    one page per docs/md/<slug>.md
 *   docs/docs/<slug>.md      the Markdown copy of that page
 *   docs/docs/search-index.json  the client-side search rows
 *   docs/<slug>.html         a redirect stub for the old flat address
 *   docs/blog/, docs/vs/     redirects to the same path on co-maintainer.com
 *   docs/CNAME               the custom domain
 *   docs/sitemap.xml         every page the docs domain lists
 *   docs/llms.txt            the llmstxt.org index
 *   docs/llms-full.txt       every page combined for a model
 *   docs/robots.txt          every crawler allowed, the sitemap announced
 *
 * Assets stay at docs/assets/, so a doc page reaches them through `../`.
 */
import { Marked } from "marked";
import { spawnSync } from "node:child_process";
import { copyFileSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  registryToMarkdown,
  visibleCommandNames,
} from "../src/cli/commands/registry.ts";
import { applySchemaBlock } from "../src/extensions/schema.ts";
import { logo } from "../src/server/logo.ts";
import { permissionTable, type TableKind } from "../src/github/permissions.ts";
import { ROLES_TABLE_COLUMNS, rolesTableRows } from "../ee/rbac/table.ts";
import {
  mkdir,
  readTextFile,
  stat,
  writeFile,
  writeTextFile,
} from "../src/util/runtime.ts";

const DEFAULT_OUT = new URL("../docs/", import.meta.url);
const MD_DIR = new URL("md/", DEFAULT_OUT);

/** The public origin. Canonical links and the sitemap use it. */
export const SITE_ORIGIN = "https://co-maintainer.com";

/** The custom domain GitHub Pages serves the site from. */
export const CNAME = "docs.co-maintainer.com";

/** Where a docs page lives. Its canonical link and its sitemap entry use it:
 * the same page at `SITE_ORIGIN` answers with a redirect. */
export const DOCS_ORIGIN = `https://${CNAME}`;

/** The IndexNow key. The site serves it at `<key>.txt`, which proves to the
 * search engines that a submitted address is ours. It is public by design. */
export const INDEXNOW_KEY = "0a49654d722e4acc8597b194fad0e7e6";

/** The page views of the docs site, under the website id co-maintainer.com
 * uses. `data-domains` keeps a local preview out of the numbers. Only content
 * pages carry these: a redirect stub leaves before a view is worth counting. */
const ANALYTICS_TAGS = ["script.js", "recorder.js"]
  .map(
    (file) =>
      `<script defer src="https://umami.ordu.dev/${file}" data-website-id="5c8e6df5-063d-4031-9eb6-f43138e09e2d" data-domains="${CNAME}"></script>`,
  )
  .join("\n");

type NavItem = { slug: string; label: string };
type NavSection = { title: string; items: NavItem[] };
/** A heading the search index and the on-page table of contents both use. */
export type Heading = { id: string; text: string; level: number };
/** One searchable row: a page, or a section of a page. */
export type SearchEntry = {
  slug: string;
  label: string;
  section: string;
  heading: string;
  hash: string;
};

/** Sidebar groups. Add pages here. Top bar stays minimal. */
const NAV: NavSection[] = [
  {
    title: "Getting started",
    items: [
      { slug: "getting-started", label: "Quickstart" },
      { slug: "probe", label: "Probe" },
      { slug: "init", label: "Init" },
      { slug: "sync", label: "Sync" },
      { slug: "view", label: "View guides" },
    ],
  },
  {
    title: "Review",
    items: [
      { slug: "review", label: "Review" },
      { slug: "local-review", label: "Local review" },
      { slug: "remote-review", label: "Remote review" },
      { slug: "mcp", label: "co-maintainer MCP" },
      { slug: "ci", label: "CI" },
      { slug: "review-policy", label: "Review policy" },
      { slug: "local-pr-review", label: "PR review" },
      { slug: "commit-watch-review", label: "Commit watch review" },
      { slug: "extensions", label: "Extensions" },
      { slug: "companions", label: "Companions" },
    ],
  },
  {
    title: "Self-hosted",
    items: [
      { slug: "serve", label: "Serve" },
      { slug: "dashboard", label: "Dashboard" },
      { slug: "github-app", label: "GitHub App" },
    ],
  },
  {
    title: "Cloud",
    items: [{ slug: "cloud", label: "Cloud" }],
  },
  {
    title: "Reference",
    items: [
      { slug: "commands", label: "Commands" },
      { slug: "configuration", label: "Configuration" },
      { slug: "providers", label: "AI providers" },
      { slug: "authentication", label: "Authentication" },
      { slug: "caching", label: "Caching" },
      { slug: "codegraph", label: "Codegraph" },
      { slug: "cost", label: "Cost" },
      { slug: "load-test", label: "Load test" },
      { slug: "troubleshooting", label: "Troubleshooting" },
    ],
  },
];

/** The Enterprise Docs: their own page set, reached from the navbar. The left
 * menu of an Enterprise page lists this group first, then the groups above. */
const ENTERPRISE_NAV: NavSection = {
  title: "Enterprise",
  items: [
    { slug: "enterprise", label: "License and modules" },
    { slug: "roles", label: "Roles" },
  ],
};

const FOSS_PAGES: NavItem[] = NAV.flatMap((s) => s.items);
const ALL_PAGES: NavItem[] = [...FOSS_PAGES, ...ENTERPRISE_NAV.items];

/** True for a page of the Enterprise Docs. */
function isEnterprise(slug: string): boolean {
  return ENTERPRISE_NAV.items.some((item) => item.slug === slug);
}

/** Which sidebar group and label a slug belongs to, for the search index. */
const SECTION_OF = new Map<string, string>();
const LABEL_OF = new Map<string, string>();
for (const section of [...NAV, ENTERPRISE_NAV]) {
  for (const item of section.items) {
    SECTION_OF.set(item.slug, section.title);
    LABEL_OF.set(item.slug, item.label);
  }
}

/** The client-side search index: one row per page, plus one per section, so a
 * query can land on a heading instead of only a whole page. */
export function searchEntriesFor(
  slug: string,
  headings: readonly Heading[],
): SearchEntry[] {
  const label = LABEL_OF.get(slug) ?? slug;
  const section = SECTION_OF.get(slug) ?? "";
  const entries: SearchEntry[] = [
    { slug, label, section, heading: "", hash: "" },
  ];
  for (const heading of headings) {
    entries.push({
      slug,
      label,
      section,
      heading: heading.text,
      hash: heading.id,
    });
  }
  return entries;
}

export function searchJson(entries: readonly SearchEntry[]): string {
  return `${JSON.stringify(entries)}\n`;
}

/** The one-sentence summary at the top of `llms.txt`. */
export const LLMS_SUMMARY =
  "co-maintainer learns a GitHub repository from its code, pull requests, and history, then reviews pull requests and local changes against that knowledge.";

/** The newest released version and its date, read from the first
 * `## [x.y.z] - date` heading of CHANGELOG.md. A beta changes only
 * package.json, so the site keeps stating the last stable release. */
export type SiteFacts = { version: string; date: string | undefined };

export function siteFacts(changelog: string): SiteFacts {
  for (const line of changelog.split("\n")) {
    const match = /^## \[(\d+\.\d+\.\d+)\](?: - (\d{4}-\d{2}-\d{2}))?/.exec(
      line,
    );
    if (match) return { version: match[1]!, date: match[2] };
  }
  throw new Error("CHANGELOG.md has no released version");
}

/** The "Facts" block at the top of `llms.txt` and `llms-full.txt`: short,
 * dated statements a model can quote instead of guessing from an old
 * snapshot. The command list comes from the command registry. */
export function llmsFacts(
  facts: SiteFacts,
  commands: readonly string[],
): string[] {
  const released = facts.date ? `, released ${facts.date}` : "";
  return [
    "## Facts",
    "",
    `- Latest version: ${facts.version}${released}. Changelog: https://github.com/GroophyLifefor/co-maintainer/blob/main/CHANGELOG.md`,
    "- License: MIT. Source: https://github.com/GroophyLifefor/co-maintainer",
    "- Install: `npm install -g co-maintainer`. Needs Node 24 or newer.",
    `- Commands: ${commands.map((name) => `\`${name}\``).join(", ")}. \`sync\` keeps the review guides up to date (its old name was \`remake\`).`,
    "- AI providers: OpenRouter, OpenAI, Anthropic and OpenCode, on your own model key.",
    "- Git platform: GitHub only.",
    "- Runs as a CLI on your machine, in CI, or as a self-hosted GitHub App with `serve`. A hosted service runs `serve` at cloud.co-maintainer.com.",
    `- Compared with CodeRabbit: ${SITE_ORIGIN}/vs/coderabbit.html`,
    "",
  ];
}

/** `llms.txt` (llmstxt.org): the title, one summary line, the facts, and a
 * link to the Markdown copy of every page, grouped the way the sidebar is. */
export function llmsTxt(facts?: string[]): string {
  const lines = [
    `# co-maintainer`,
    "",
    `> ${LLMS_SUMMARY}`,
    "",
    ...(facts ?? []),
  ];
  for (const section of [...NAV, ENTERPRISE_NAV]) {
    lines.push(`## ${section.title}`, "");
    for (const { slug, label } of section.items) {
      lines.push(`- [${label}](${SITE_ORIGIN}/docs/${slug}.md)`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** `llms-full.txt`: the same content as `llms.txt`, with every page's Markdown
 * inlined below its link so a model can read the whole site in one request. */
export function llmsFullTxt(
  pages: ReadonlyArray<{ slug: string; md: string }>,
  facts?: string[],
): string {
  const lines = [
    `# co-maintainer`,
    "",
    `> ${LLMS_SUMMARY}`,
    "",
    ...(facts ?? []),
  ];
  for (const { slug, md } of pages) {
    lines.push(
      `---`,
      "",
      `Source: ${SITE_ORIGIN}/docs/${slug}.md`,
      "",
      md.trim(),
      "",
    );
  }
  return lines.join("\n");
}

/** The `commands.md` page, generated from the command registry. */
export function commandsMarkdown(): string {
  return `# Commands

Reference for every visible command. This page is generated from the command
registry in the source, so it always matches \`co-maintainer help\` and
\`co-maintainer help <command>\`.

${registryToMarkdown()}
See [Configuration](configuration.md) for the \`config.json\` keys, and
[Troubleshooting](troubleshooting.md) for a failing command.
`;
}

/** Rewrites every `<!-- permissions:KIND:start -->` block from
 * `permissionTable`, so a permission table cannot drift from the code. */
export function applyPermissionBlocks(md: string): string {
  return md.replace(
    /<!-- permissions:([a-z-]+):start -->[\s\S]*?<!-- permissions:\1:end -->/g,
    (_, kind: string) =>
      `<!-- permissions:${kind}:start -->\n${permissionTable(kind as TableKind)}\n<!-- permissions:${kind}:end -->`,
  );
}

/** Rewrites the `<!-- roles:start -->` block from the permission list and the
 * role definitions, the same rows the dashboard's Roles page shows. */
export function applyRolesBlock(md: string): string {
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const table = [
    line(ROLES_TABLE_COLUMNS),
    line(ROLES_TABLE_COLUMNS.map(() => "---")),
    ...rolesTableRows().map(line),
  ].join("\n");
  return md.replace(
    /<!-- roles:start -->[\s\S]*?<!-- roles:end -->/g,
    () => `<!-- roles:start -->\n${table}\n<!-- roles:end -->`,
  );
}

/** The old flat addresses, and where each one points now. `remake` was the
 * name this page had before it was renamed, and its address must keep resolving. */
export const LEGACY_REDIRECTS: ReadonlyArray<{ from: string; to: string }> = [
  ...FOSS_PAGES.map(({ slug }) => ({ from: slug, to: slug })),
  { from: "remake", to: "sync" },
];

/** Pages that left the docs for a page of co-maintainer.com. Their old
 * `docs/<slug>.html` address stays as a stub that points there. */
export const MOVED_TO_ROOT: readonly string[] = ["privacy"];

/** Pages that lived at the root of this site and are now served by
 * co-maintainer.com. Each old address stays as a redirect. */
export const SITE_PAGES: readonly string[] = [
  "privacy",
  "trust",
  "why-should-i-choose-it",
  "vs/coderabbit",
];

/** The blog left this repository for co-maintainer.com. Each old address
 * under `docs/blog/` stays as a redirect to the same path there. */
export const BLOG_PAGES: readonly string[] = [
  "index",
  "ai-code-review-learns-from-past-pr-reviews",
  "ai-code-review-without-sending-code-to-a-vendor",
  "github-app-ai-review-own-api-key",
  "self-hosted-ai-code-review",
];

/** A doc page reaches the shared assets through this prefix. */
const ASSET_PREFIX = "../assets/";
/** The logo of a doc page opens the landing page, which co-maintainer.com
 * serves. The root of the docs site only redirects to Getting started. */
const HOME_HREF = `${SITE_ORIGIN}/`;

export function esc(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] ?? c,
  );
}

/** The first real paragraph of a page, as a plain sentence for `<meta
 * description>`. Markdown is stripped so the tag reads as prose, and the text
 * is cut at a word boundary near 155 characters, the length search engines
 * show. */
export function pageDescription(md: string): string {
  const withoutFences = md.replace(/```[\s\S]*?```/g, "");
  for (const block of withoutFences.split(/\r?\n\s*\r?\n/)) {
    const paragraph = block.trim();
    if (paragraph === "" || /^#{1,6}\s/.test(paragraph)) continue;
    if (/^[|>-]/.test(paragraph)) continue;
    const plain = paragraph
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (plain === "") continue;
    if (plain.length <= 155) return plain;
    const cut = plain.slice(0, 155);
    const lastSpace = cut.lastIndexOf(" ");
    return `${(lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trimEnd()}...`;
  }
  return "co-maintainer documentation.";
}

/** A Mermaid source goes into the page as markup, so a `</div>` in a label
 * must not close the box it sits in. */
function mermaidInHtml(source: string): string {
  return source.replace(/<\/div>/gi, "&lt;/div&gt;");
}

/** A diagram: the Mermaid source in a figure, drawn on the page by
 * `assets/mermaid-init.js`. The label names the section the diagram is in. */
function renderMermaidFigure(source: string, section: string): string {
  return `<figure class="dc-mermaid" aria-label="Diagram: ${esc(section)}"><div class="mermaid">${mermaidInHtml(source)}</div></figure>`;
}

function decodeEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

const MERMAID_CDN =
  "https://cdn.jsdelivr.net/npm/mermaid@11.4.0/dist/mermaid.min.js";

/** One-time vendor file so docs work without a CDN at view time. `fetch` is
 * off in a test build, which must not reach the network. */
async function ensureMermaidBundle(
  assetsDir: URL,
  download: boolean,
): Promise<void> {
  const out = new URL("mermaid.min.js", assetsDir);
  try {
    await stat(out);
    return;
  } catch {
    /* download below */
  }
  if (!download) return;
  const resp = await fetch(MERMAID_CDN);
  if (!resp.ok) {
    throw new Error(`Failed to download mermaid: HTTP ${resp.status}`);
  }
  await writeFile(out, new Uint8Array(await resp.arrayBuffer()));
  console.log("wrote assets/mermaid.min.js");
}

/** Where the shared design files live. The docs take their tokens, shared
 * styles and fonts from here, as the dashboard does, so they cannot drift apart.
 * The site itself lives in the private co-maintainer-website repository. */
const SITE_DIR = new URL("../design/", import.meta.url);

/** The files the docs copy from `design/` into `docs/assets/`, as they are:
 * the tokens (its first line holds the sha256 of its source), the shared
 * styles, and the fonts with their licenses. */
const SITE_FILES: ReadonlyArray<{ from: string; to: string }> = [
  { from: "tokens.css", to: "tokens.css" },
  { from: "fonts.css", to: "fonts.css" },
  { from: "landing.css", to: "landing.css" },
  { from: "pages.css", to: "pages.css" },
];

/** Copies the design files from `design/` into the docs' own `assets/`. The
 * docs are served from their own domain, so a stylesheet cannot be linked
 * across. Fonts are copied by name pattern: every file fonts.css names. */
export async function copySiteAssets(assetsDir: URL): Promise<string[]> {
  const copied: string[] = [];
  const copy = (source: URL, target: URL, label: string) => {
    copyFileSync(source, target);
    copied.push(label);
  };
  for (const { from, to } of SITE_FILES) {
    copy(new URL(from, SITE_DIR), new URL(to, assetsDir), to);
  }
  await mkdir(new URL("fonts/", assetsDir), { recursive: true });
  const fonts = await readTextFile(new URL("fonts.css", SITE_DIR));
  const names = new Set(
    [...fonts.matchAll(/url\("fonts\/([^"]+)"\)/g)].map((m) => m[1]!),
  );
  // The license of a font travels with the font.
  for (const entry of readdirSync(new URL("fonts/", SITE_DIR))) {
    if (names.has(entry) || entry.endsWith("-LICENSE.txt")) {
      copy(
        new URL(`fonts/${entry}`, SITE_DIR),
        new URL(`fonts/${entry}`, assetsDir),
        `fonts/${entry}`,
      );
    }
  }
  return copied;
}

/** A `co-maintainer` line: the command name after it is `sh-cmd`, a flag is
 * `sh-flag`, a comment is `sh-comment`. Everything else is plain text. */
function highlightShellTail(tail: string): string {
  return tail.replace(
    /(\s+)|(#.*)|(--[\w-]+(?:=[^\s\\]*)?)|([^\s#]+)/g,
    (part, ws, comment, flag, word) => {
      if (ws !== undefined) return ws;
      if (comment !== undefined) {
        return `<span class="sh-comment">${esc(comment)}</span>`;
      }
      if (flag !== undefined) {
        return `<span class="sh-flag">${esc(flag)}</span>`;
      }
      if (word !== undefined) return esc(word);
      return esc(part);
    },
  );
}

function highlightShellLine(line: string): string {
  const cm = line.match(/^(\s*)co-maintainer(\s+)([^\s-]\S*)(.*)$/);
  if (cm) {
    return `${esc(cm[1])}co-maintainer${esc(cm[2])}<span class="sh-cmd">${esc(cm[3])}</span>${highlightShellTail(cm[4])}`;
  }
  if (/^\s*#/.test(line)) {
    return `<span class="sh-comment">${esc(line)}</span>`;
  }
  const lead = line.match(/^(\s*)/)?.[1] ?? "";
  return esc(lead) + highlightShellTail(line.slice(lead.length));
}

/** The copy button of a code block. The icons come from the page's sprite. */
const COPY_BUTTON = `<button type="button" class="copy" aria-label="Copy code"><svg class="ci-idle" width="16" height="16" aria-hidden="true"><use href="#i-copy"/></svg><svg class="ci-done" width="16" height="16" aria-hidden="true"><use href="#i-check"/></svg><span class="copied" role="status">Copied</span></button>`;

/** A code block. A shell block is one `dc-ln` per command, so a command that
 * wraps hangs under its first word. */
function renderCodeBlock(source: string, lang: string): string {
  const code = source.replace(/\n$/, "");
  const shell = /^(sh|bash|shell)$/.test(lang);
  const inner = shell
    ? code
        .split("\n")
        .map(
          (line, i, all) =>
            `<span class="dc-ln">${highlightShellLine(line)}${i < all.length - 1 ? "\n" : ""}</span>`,
        )
        .join("")
    : esc(code);
  return `<div class="dc-code"><pre><code>${inner}</code></pre>${COPY_BUTTON}</div>`;
}

/** Inline code that is a number (`10`, `$0`, `1.6.0`): numbers are text, never mono. */
const NUMBER_ONLY = /^[\s$€£%+\-−.,0-9]+$/;

/** Inline code that is a sentence (an error message quoted from the program): mono is for code, commands, IDs and
 * URLs, so a sentence reads as a quotation. The test is the design audit's own (scripts/ds/check-ds.mjs). */
function isProse(text: string): boolean {
  return (
    text.trim().split(/\s+/).length >= 5 &&
    /\b(the|is|are|to|of|and|for|with|when|this|that|your|you|it|was|will|be)\b/i.test(
      text,
    ) &&
    !/[/=<>{}$]|--|\.\w+\(|^[a-z-]+ [a-z-]+ --/.test(text)
  );
}

/** Inline code longer than this does not fit a phone's line, so it may wrap (`copy-val`). */
const LONG_CODE = 36;

/** In a table cell the columns share one line, so code longer than this may wrap. */
const LONG_CELL_CODE = 16;

/** Lets the long code of a table cell wrap (`copy-val`), after a slash, an equals sign, a bar or a dot. */
function wrapCellCode(html: string): string {
  return html.replace(/<code>([^<]*)<\/code>/g, (match, code: string) =>
    code.replace(/&[#a-z0-9]+;/gi, "_").length > LONG_CELL_CODE
      ? `<code class="copy-val">${code.replace(code.includes(" ") ? /([/=|])(?=[^/=|.])/g : /([/=|.])(?=[^/=|.])/g, "$1<wbr>")}</code>`
      : match,
  );
}

/** The arrow `→` in text is an icon with hidden text, never a typed symbol. */
const ARROW = `<svg class="dc-arr" width="16" height="16" aria-hidden="true"><use href="#i-arrow"/></svg><span class="dc-sr">to</span>`;

/** Renders a page's Markdown with the docs' own classes, so every element is
 * one the design system styles: `pg-h3` headings, `pg-text` paragraphs,
 * `pg-a` links, `pg-tbl` tables, `dc-code` blocks, `dc-mermaid` diagrams.
 * One renderer per page: a table and a diagram are named after the heading
 * above them. */
export function markdownToHtml(md: string): Promise<string> {
  let section = "";
  const parser = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        if (depth <= 2) section = headingText(inner);
        if (depth === 1) return `<h1 class="pg-h1">${inner}</h1>\n`;
        if (depth === 2) return `<h2 class="pg-h3">${inner}</h2>\n`;
        if (depth === 3) return `<h3 class="dc-h3">${inner}</h3>\n`;
        return `<h${depth} class="dc-h4">${inner}</h${depth}>\n`;
      },
      paragraph({ tokens }) {
        return `<p class="pg-text">${this.parser.parseInline(tokens)}</p>\n`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        const hint = title ? ` title="${esc(title)}"` : "";
        return `<a class="pg-a" href="${esc(href)}"${hint}>${text}</a>`;
      },
      codespan({ text }) {
        if (NUMBER_ONLY.test(text)) return esc(text);
        if (isProse(text)) return `<q>${esc(text)}</q>`;
        if (text.length > LONG_CODE) {
          // A value too long for a phone's line wraps after a slash, an equals sign or a bar, never in the middle of
          // a word unless it must.
          const broken = esc(text).replace(/([/=|])/g, "$1<wbr>");
          return `<code class="copy-val">${broken}</code>`;
        }
        return `<code>${esc(text)}</code>`;
      },
      text(token) {
        if ("tokens" in token && token.tokens) {
          return this.parser.parseInline(token.tokens);
        }
        const text =
          "escaped" in token && token.escaped ? token.text : esc(token.text);
        return text.replaceAll("→", ARROW);
      },
      code({ text, lang }) {
        const kind = (lang ?? "").split(/\s+/)[0] ?? "";
        if (kind === "mermaid")
          return `${renderMermaidFigure(text.trim(), section)}\n`;
        return `${renderCodeBlock(text, kind)}\n`;
      },
      table({ header, rows }) {
        const names = header.map((cell) =>
          headingText(this.parser.parseInline(cell.tokens)),
        );
        const head = header
          .map(
            (cell) =>
              `<th scope="col">${this.parser.parseInline(cell.tokens)}</th>`,
          )
          .join("");
        const body = rows
          .map(
            (row) =>
              `<tr>${row
                .map(
                  (cell, i) =>
                    `<td data-k="${esc(names[i] ?? "")}">${wrapCellCode(this.parser.parseInline(cell.tokens))}</td>`,
                )
                .join("")}</tr>`,
          )
          .join("\n");
        return `<div class="pg-tbl"><table aria-label="${esc(section)}"><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>\n`;
      },
    },
  });
  return Promise.resolve(parser.parse(md)).then((html) =>
    html
      .replace(/<(ul|ol)( start="\d+")?>/g, '<$1$2 class="dc-list">')
      .replace(/<blockquote>/g, '<blockquote class="dc-note">'),
  );
}

function rewriteMdLinks(html: string): string {
  return html.replace(
    /href="([^"]+\.md)(#[^"]*)?"/g,
    (_match, path: string, hash = "") => {
      if (path.startsWith("http") || path.startsWith("/")) return _match;
      return `href="${path.replace(/\.md$/, ".html")}${hash}"`;
    },
  );
}

/** Docs prose must not use em dashes or semicolons (code fences excluded). */
export function lintDocMd(md: string, name: string): void {
  const prose = md.replace(/```[\s\S]*?```/g, "");
  if (/\u2014/.test(prose)) {
    throw new Error(`${name}: em dash is not allowed in docs`);
  }
  if (/;/.test(prose)) {
    throw new Error(`${name}: semicolon is not allowed in docs prose`);
  }
}

function fixMdSourceLinks(md: string): string {
  return md.replace(
    /\]\(([^)]+\.md)(#[^)]*)?\)/g,
    (match, path: string, hash = "") => {
      if (path.startsWith("http")) return match;
      const base = path.replace(/^\.\//, "").replace(/^md\//, "");
      return `](${base}${hash})`;
    },
  );
}

/** A heading's plain text: tags dropped and the entities marked emits decoded,
 * so `&#39;` and `&amp;` do not leak into an id or the table of contents. */
function headingText(raw: string): string {
  return decodeEntities(raw.replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Gives every `##` and `###` an id, and lists the `##` headings as the
 * page's "On this page". */
function buildToc(bodyHtml: string): {
  html: string;
  toc: string;
  headings: Heading[];
} {
  const headings: Heading[] = [];
  // The commands page repeats headings such as `### AI` under every command, so
  // the same id would appear several times and collapse deep links and search
  // results onto the first one. A later duplicate gets a `-2`, `-3`, suffix.
  const used = new Map<string, number>();
  const withIds = bodyHtml.replace(
    /<h([23])( class="[^"]*")>([\s\S]*?)<\/h\1>/g,
    (_m, level: string, cls: string, raw: string) => {
      const text = headingText(raw);
      const base = headingId(text);
      if (!base) return `<h${level}${cls}>${raw}</h${level}>`;
      const seen = used.get(base) ?? 0;
      used.set(base, seen + 1);
      const id = seen === 0 ? base : `${base}-${seen + 1}`;
      headings.push({ id, text, level: Number(level) });
      return `<h${level}${cls} id="${esc(id)}">${raw}</h${level}>`;
    },
  );
  const tocHeadings = headings.filter((h) => h.level === 2);
  if (tocHeadings.length < 2) {
    return { html: withIds, toc: "", headings };
  }
  const toc =
    `<nav class="pg-toc" aria-label="On this page"><p class="pg-toc-h">On this page</p><ul>` +
    tocHeadings
      .map((h) => `<li><a href="#${esc(h.id)}">${esc(h.text)}</a></li>`)
      .join("") +
    `</ul></nav>`;
  return { html: withIds, toc, headings };
}

/** The page body in the docs' layout: the title and its first paragraph on top,
 * then one section per `##` heading, each named by its heading. */
export function pageSections(bodyHtml: string): string {
  const [top = "", ...rest] = bodyHtml.split(/(?=<h2 class="pg-h3")/);
  const lede = top.replace(/<p class="pg-text">/, '<p class="pg-lede">');
  const title = /^(<h1[\s\S]*?<\/h1>\s*)/.exec(lede)?.[1] ?? "";
  const afterTitle = lede.slice(title.length);
  const first =
    /^<p class="pg-lede">[\s\S]*?<\/p>\s*/.exec(afterTitle)?.[0] ?? "";
  const extra = afterTitle.slice(first.length).trim();
  const out = [`<div class="pg-top">${title}${first}</div>`];
  if (extra) out.push(`<section class="pg-sec tight">${extra}</section>`);
  for (const chunk of rest) {
    const id = /^<h2 class="pg-h3" id="([^"]+)"/.exec(chunk)?.[1];
    const label = id ? ` aria-labelledby="${id}"` : "";
    out.push(`<section class="pg-sec tight"${label}>${chunk.trim()}</section>`);
  }
  return out.join("\n    ");
}

/** The icons of the docs chrome and the brand mark, as one sprite the page
 * carries itself: the pages work from a folder, with no request but its own. */
const SPRITE = `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="mark" viewBox="0 0 100 100"><path d="M78 28 A37 37 0 1 0 78 72" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round"/><path fill="currentColor" fill-rule="evenodd" d="M35 50 a15 15 0 1 0 30 0 a15 15 0 1 0 -30 0 Z M48.5 46 a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0 Z"/><path fill="currentColor" d="M60 43 L90 50 L60 57 Z"/></symbol>
  <symbol id="i-arrow" viewBox="0 0 16 16"><path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-check" viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-copy" viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10.5 5.5V4.3a1.8 1.8 0 0 0-1.8-1.8H4.3a1.8 1.8 0 0 0-1.8 1.8v4.4a1.8 1.8 0 0 0 1.8 1.8h1.2" fill="none" stroke="currentColor" stroke-width="1.4"/></symbol>
  <symbol id="l-search" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/></g></symbol>
  <symbol id="l-chevron-down" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></g></symbol>
</svg>`;

/** The navbar: the brand, Docs, Enterprise Docs and the Ctrl K search. The link
 * of the edition the open page belongs to is marked. */
function navBar(activeSlug: string): string {
  const enterprise = isEnterprise(activeSlug);
  const docs = enterprise ? "" : ' aria-current="page"';
  const ee = enterprise ? ' aria-current="page"' : "";
  return `<header class="nav" id="nav">
<div class="w">
  <a class="brand" href="${HOME_HREF}" aria-label="co-maintainer.com home page"><svg width="24" height="24" aria-hidden="true"><use href="#mark"/></svg><span class="nw">co-maintainer</span></a>
  <button type="button" class="menu-btn" aria-label="Menu" aria-expanded="false">Menu</button>
  <nav class="menu" aria-label="Docs">
    <a href="getting-started.html"${docs}>Docs</a>
    <a href="enterprise.html"${ee}>Enterprise Docs</a>
  </nav>
  <div class="right">
    <div class="nsearch"><button type="button" class="nsbox" id="cmdk-open" aria-haspopup="dialog" aria-controls="cmdk"><svg width="16" height="16" aria-hidden="true"><use href="#l-search"/></svg><span class="nsbox-t">Search</span><kbd>Ctrl K</kbd></button></div>
  </div>
</div>
</header>`;
}

/** The left menu: every docs page in its group, the open page marked. */
function sidebarHtml(activeSlug: string): string {
  const sections = isEnterprise(activeSlug) ? [ENTERPRISE_NAV, ...NAV] : NAV;
  const groups = sections
    .map((section) => {
      const items = section.items
        .map(({ slug, label }) => {
          const current = slug === activeSlug ? ' aria-current="page"' : "";
          return `<li><a href="${slug}.html"${current}>${esc(label)}</a></li>`;
        })
        .join("\n        ");
      return `<div class="dc-grp"><p class="dc-side-h">${esc(section.title)}</p><ul>
        ${items}
      </ul></div>`;
    })
    .join("\n      ");
  return `<nav class="dc-side" id="dc-side" aria-label="Documentation">
    <button type="button" class="dc-side-btn" aria-expanded="false" aria-controls="dc-side-list">Docs menu<svg width="16" height="16" aria-hidden="true"><use href="#l-chevron-down"/></svg></button>
    <div class="dc-side-list" id="dc-side-list">
      ${groups}
    </div>
  </nav>`;
}

/** The Ctrl K menu: its rows come from `docs.js`, which reads the page's own
 * lists and `search-index.json`. */
const CMDK = `<div class="cmdk-scrim" id="cmdk-scrim" hidden></div>
<div class="cmdk" id="cmdk" role="dialog" aria-modal="true" aria-label="Search the docs" hidden>
  <label class="cmdk-in"><svg width="16" height="16" aria-hidden="true"><use href="#l-search"/></svg><input type="text" id="cmdk-q" role="combobox" aria-expanded="true" aria-controls="cmdk-list" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="Search docs" aria-label="Search the docs"><kbd>Esc</kbd></label>
  <div class="cmdk-list" id="cmdk-list" role="listbox" aria-label="Results"></div>
</div>`;

export function docPageShell(
  title: string,
  bodyHtml: string,
  toc: string,
  activeSlug: string,
  description: string,
): string {
  const canonical = `${DOCS_ORIGIN}/docs/${activeSlug}.html`;
  const fullTitle = `${title} · co-maintainer docs`;
  const image = `${SITE_ORIGIN}/assets/og.png`;
  // TechArticle suits a reference page. `<` is escaped, so no text can close
  // the script tag.
  const articleLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: title,
    description,
    url: canonical,
    mainEntityOfPage: canonical,
    inLanguage: "en",
    image,
    publisher: {
      "@type": "Organization",
      name: "co-maintainer",
      url: SITE_ORIGIN,
    },
  }).replaceAll("<", "\\u003c");
  return `<!DOCTYPE html>
<html lang="en"${isEnterprise(activeSlug) ? ' data-edition="enterprise"' : ""} data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${canonical}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="co-maintainer">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${image}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(fullTitle)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${image}">
<script type="application/ld+json">${articleLd}</script>
<link rel="stylesheet" href="${ASSET_PREFIX}fonts.css">
<link rel="stylesheet" href="${ASSET_PREFIX}tokens.css">
<link rel="stylesheet" href="${ASSET_PREFIX}landing.css">
<link rel="stylesheet" href="${ASSET_PREFIX}pages.css">
<link rel="stylesheet" href="${ASSET_PREFIX}docs.css">
<link rel="icon" href="${ASSET_PREFIX}logo.png">
${ANALYTICS_TAGS}
</head>
<body class="dc-app">
${SPRITE}
${navBar(activeSlug)}
<main class="w pg-main">
<div class="dc">
  ${sidebarHtml(activeSlug)}
  <div class="dc-scroll" data-scroll>
    <div class="pg-col">
    ${bodyHtml}
    </div>
    ${toc}
  </div>
</div>
</main>
${CMDK}
<script src="${ASSET_PREFIX}mermaid.min.js"></script>
<script src="${ASSET_PREFIX}mermaid-init.js"></script>
<script src="${ASSET_PREFIX}docs.js"></script>
</body>
</html>`;
}

/** A redirect page. GitHub Pages cannot answer 301, so it carries a meta
 * refresh, a `location.replace` that keeps the query and the anchor of the old
 * address, a canonical link for crawlers, and a visible link so a reader
 * without either still finds the page. */
function stubPage(options: {
  title: string;
  description: string;
  target: string;
  canonical: string;
  text: string;
}): string {
  const { title, description, target, canonical, text } = options;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <meta name="robots" content="noindex">
  <script>location.replace(${JSON.stringify(target)} + location.search + location.hash)</script>
  <meta http-equiv="refresh" content="0; url=${target}">
  <link rel="canonical" href="${canonical}">
</head>
<body>
  <p>This page moved to <a href="${target}">${text}</a>.</p>
</body>
</html>`;
}

/** The redirect stub that now lives at an old flat address. */
export function redirectStub(to: string): string {
  const target = `docs/${to}.html`;
  const canonical = `${DOCS_ORIGIN}/${target}`;
  return stubPage({
    title: "Moved · co-maintainer docs",
    description: `This co-maintainer docs page moved to ${canonical}.`,
    target,
    canonical,
    text: target,
  });
}

/** The stub left for a page co-maintainer.com serves now: at the root of this
 * site, and at `docs/<slug>.html` for a page in MOVED_TO_ROOT. */
export function sitePageStub(slug: string): string {
  return movedStub(`${SITE_ORIGIN}/${slug}.html`);
}

/** The redirect to one address of co-maintainer.com. */
export function movedStub(target: string): string {
  return stubPage({
    title: "Moved · co-maintainer",
    description: `This co-maintainer page moved to ${target}.`,
    target,
    canonical: target,
    text: target,
  });
}

/** Hand written pages outside the docs, besides the ones in `MOVED_TO_ROOT`,
 * listed in the sitemap by their path under the site root. */
export const HAND_PAGES: readonly string[] = [
  "vs/coderabbit",
  "trust",
  "why-should-i-choose-it",
];

/** Every indexable address, for sitemap.xml: the landing page (left out with
 * `landing: false`), the hand written root pages, then every doc page. `lastmod` names the date a page's
 * source last changed, by its path under `docs/` (`index.html`,
 * `privacy.html`, `md/init.md`), and an entry without one has no date. */
export function sitemapXml(
  slugs: readonly string[],
  rootPages: readonly string[] = [],
  lastmod: (source: string) => string | undefined = () => undefined,
  blogPages: ReadonlyArray<{ path: string; date?: string }> = [],
  { landing = true }: { landing?: boolean } = {},
): string {
  const urls: Array<{ url: string; source: string }> = landing
    ? [{ url: `${SITE_ORIGIN}/`, source: "index.html" }]
    : [];
  for (const page of rootPages) {
    urls.push({ url: `${SITE_ORIGIN}/${page}.html`, source: `${page}.html` });
  }
  for (const slug of slugs) {
    urls.push({
      url: `${DOCS_ORIGIN}/docs/${slug}.html`,
      source: `md/${slug}.md`,
    });
  }
  const entries = urls.map(({ url, source }) => {
    const date = lastmod(source);
    return `  <url><loc>${esc(url)}</loc>${date ? `<lastmod>${date}</lastmod>` : ""}</url>`;
  });
  for (const { path, date } of blogPages) {
    entries.push(
      `  <url><loc>${esc(`${SITE_ORIGIN}/${path}`)}</loc>${date ? `<lastmod>${date}</lastmod>` : ""}</url>`,
    );
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>
`;
}

/** The date a file under `docs/` last changed: today when it has changes
 * that are not committed, otherwise the date of the last commit that touched
 * it. Without git, or for a file git does not know, there is no date. */
export function gitLastModified(
  docsDir: string,
  source: string,
  today = new Date().toISOString().slice(0, 10),
): string | undefined {
  const git = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: docsDir, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const changed = git(["status", "--porcelain", "--", source]);
  if (changed === undefined) return undefined;
  if (changed !== "") return today;
  const date = git(["log", "-1", "--format=%cs", "--", source]);
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

/** robots.txt: every crawler may read the whole site, AI crawlers named
 * too, and the docs site's own sitemap is announced. */
export function robotsTxt(): string {
  const groups = [
    "*",
    "GPTBot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "ClaudeBot",
    "Claude-SearchBot",
    "PerplexityBot",
    "Google-Extended",
  ].map((agent) => `User-agent: ${agent}\nAllow: /\n`);
  return `${groups.join("\n")}\nSitemap: ${DOCS_ORIGIN}/sitemap.xml\n`;
}

/** The marked block in the landing page that the build fills: canonical,
 * Open Graph and Twitter tags, and the JSON-LD facts. */
const LANDING_SEO = /<!-- seo:start -->[\s\S]*?<!-- seo:end -->/;

export function landingSeoBlock(facts: SiteFacts, faq = ""): string {
  const title = "co-maintainer · open source AI code review for your repo";
  const description =
    "An open source PR reviewer that learns how your repository is reviewed from its code and past PR reviews, then reviews like that, on your own model key.";
  const image = `${SITE_ORIGIN}/assets/og.png`;
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "co-maintainer",
    description,
    url: `${SITE_ORIGIN}/`,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Linux, macOS, Windows",
    softwareVersion: facts.version,
    ...(facts.date ? { dateModified: facts.date } : {}),
    license: "https://opensource.org/licenses/MIT",
    codeRepository: "https://github.com/GroophyLifefor/co-maintainer",
    downloadUrl: "https://www.npmjs.com/package/co-maintainer",
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  };
  return [
    "<!-- seo:start -->",
    `<link rel="canonical" href="${SITE_ORIGIN}/">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="co-maintainer">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${SITE_ORIGIN}/">`,
    `<meta property="og:image" content="${image}">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    `<meta property="og:image:alt" content="co-maintainer logo with npm install -g co-maintainer">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`,
    `<meta name="twitter:image" content="${image}">`,
    `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`,
    ...(faq ? [faq] : []),
    "<!-- seo:end -->",
  ].join("\n");
}

/** The landing page with its marked block filled. A page without the
 * markers is returned as it is. */
export function applyLandingSeo(html: string, facts: SiteFacts): string {
  return html.replace(LANDING_SEO, () =>
    landingSeoBlock(facts, faqJsonLd(html)),
  );
}

/** The questions of the landing page's FAQ section: each `<summary>` with
 * the `<p class="faq-a">` after it, as plain text. The "More:" links sit in
 * their own element and are left out. */
export function faqEntries(
  html: string,
): Array<{ question: string; answer: string }> {
  const section = /<section class="faq"[\s\S]*?<\/section>/.exec(html)?.[0];
  if (!section) return [];
  const plain = (text: string) =>
    text
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
  const entries: Array<{ question: string; answer: string }> = [];
  for (const item of section.matchAll(
    /<summary>([\s\S]*?)<\/summary>[\s\S]*?<p class="faq-a">([\s\S]*?)<\/p>/g,
  )) {
    entries.push({ question: plain(item[1]!), answer: plain(item[2]!) });
  }
  return entries;
}

/** The FAQPage JSON-LD of the landing page, from its own FAQ section, so the
 * structured copy can never say something the page does not. Empty when the
 * page has no questions. */
export function faqJsonLd(html: string): string {
  const entries = faqEntries(html);
  if (entries.length === 0) return "";
  const data = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: entries.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: { "@type": "Answer", text: answer },
    })),
  };
  // `<` is escaped, so no answer can close the script tag.
  return `<script type="application/ld+json">${JSON.stringify(data).replaceAll("<", "\\u003c")}</script>`;
}

/** A few words after a page's name in its `<title>`, for pages whose name
 * alone matches no search. */
export const TITLE_TAGLINES: Readonly<Record<string, string>> = {
  init: "build guides from PR history",
  sync: "keep review guides up to date",
  probe: "estimate cost before you run",
};

export type BuildOptions = {
  /** Where the site is written. Defaults to the repository `docs/` folder. */
  outDir?: URL;
  /** Download the vendored Mermaid bundle when it is missing. A test build
   * passes false so it never reaches the network. */
  fetchAssets?: boolean;
  /** Suppress the per-page progress line. */
  quiet?: boolean;
};

/** Where the build reports what it did, one line at a time. */
type Log = (line: string) => void;

/** A page as `llms-full.txt` inlines it. */
type BuiltPage = { slug: string; md: string };

/** Writes what the pages need beside them: the assets, and the files GitHub
 * Pages and the search engines read from the root. */
async function writeSiteFiles(
  out: URL,
  assetsDir: URL,
  downloadAssets: boolean,
  log: Log,
): Promise<void> {
  await ensureMermaidBundle(assetsDir, downloadAssets);
  for (const file of await copySiteAssets(assetsDir)) {
    log(`copied assets/${file} from design/`);
  }
  await writeFile(new URL("logo.png", assetsDir), logo);
  await writeFile(new URL(".nojekyll", out), new Uint8Array());
  await writeTextFile(new URL("CNAME", out), `${CNAME}\n`);
  await writeTextFile(new URL(`${INDEXNOW_KEY}.txt`, out), INDEXNOW_KEY);
}

/** Writes one docs page and its Markdown copy, and returns what the search
 * index and `llms-full.txt` take from it. */
async function writeDocsPage(
  slug: string,
  pagesDir: URL,
): Promise<{ md: string; entries: SearchEntry[] }> {
  const mdPath = new URL(`${slug}.md`, MD_DIR);
  const source = await readTextFile(mdPath);
  let md = applySchemaBlock(applyRolesBlock(applyPermissionBlocks(source)));
  if (md !== source) await writeTextFile(mdPath, md);
  lintDocMd(md, `${slug}.md`);
  md = fixMdSourceLinks(md);
  // The `.md` copy sits beside the `.html`, so `/docs/<slug>.md` resolves on
  // the deployed site and `llms.txt` can link straight to it.
  await writeTextFile(new URL(`${slug}.md`, pagesDir), md);
  const description = pageDescription(md);
  const rendered = rewriteMdLinks(await markdownToHtml(md));
  const { html: body, toc, headings } = buildToc(rendered);
  const entries = searchEntriesFor(slug, headings);
  const titleMatch = md.match(/^#\s+`?([^`\n]+)`?/);
  const name = titleMatch?.[1]?.trim() ?? slug;
  const tagline = TITLE_TAGLINES[slug];
  const title = tagline ? `${name}: ${tagline}` : name;
  const html = docPageShell(title, pageSections(body), toc, slug, description);
  await writeTextFile(new URL(`${slug}.html`, pagesDir), html);
  return { md, entries };
}

/** Writes the command reference, every docs page and the search index. */
async function writeDocsPages(pagesDir: URL, log: Log): Promise<BuiltPage[]> {
  // The command reference is generated from the registry, so a flag that
  // changes in the code cannot drift out of the docs.
  await writeTextFile(new URL("commands.md", MD_DIR), commandsMarkdown());
  log("wrote md/commands.md");

  const searchEntries: SearchEntry[] = [];
  const builtPages: BuiltPage[] = [];
  for (const { slug } of ALL_PAGES) {
    const { md, entries } = await writeDocsPage(slug, pagesDir);
    builtPages.push({ slug, md });
    searchEntries.push(...entries);
    log(`wrote docs/${slug}.html`);
  }

  await writeTextFile(
    new URL("search-index.json", pagesDir),
    searchJson(searchEntries),
  );
  log("wrote docs/search-index.json");
  return builtPages;
}

/** Writes `llms.txt` and `llms-full.txt` with the release facts. */
async function writeLlmsFiles(
  out: URL,
  builtPages: readonly BuiltPage[],
  log: Log,
): Promise<void> {
  // The release facts come from CHANGELOG.md, so the site states the
  // version that was released, with its date.
  const facts = siteFacts(
    await readTextFile(new URL("../CHANGELOG.md", import.meta.url)),
  );
  const factLines = llmsFacts(facts, visibleCommandNames());

  // The model-readable copies: a short index and one combined file.
  await writeTextFile(new URL("llms.txt", out), llmsTxt(factLines));
  log("wrote llms.txt");
  await writeTextFile(
    new URL("llms-full.txt", out),
    llmsFullTxt(builtPages, factLines),
  );
  log("wrote llms-full.txt");
}

/** Writes robots.txt and the page at the root of the docs site. */
async function writeRobotsAndRoot(out: URL, log: Log): Promise<void> {
  await writeTextFile(new URL("robots.txt", out), robotsTxt());
  log("wrote robots.txt");

  // The root of the docs site opens the first docs page.
  await writeTextFile(
    new URL("index.html", out),
    redirectStub("getting-started"),
  );
  log("wrote index.html (redirect to docs/getting-started.html)");
}

/** Writes a stub at every old flat address. */
async function writeLegacyRedirects(out: URL, log: Log): Promise<void> {
  for (const { from, to } of LEGACY_REDIRECTS) {
    await writeTextFile(new URL(`${from}.html`, out), redirectStub(to));
    log(`wrote ${from}.html (redirect to docs/${to}.html)`);
  }
}

/** Writes a stub for every page co-maintainer.com serves now. */
async function writeSitePageStubs(
  out: URL,
  pagesDir: URL,
  log: Log,
): Promise<void> {
  await mkdir(new URL("vs/", out), { recursive: true });
  for (const slug of SITE_PAGES) {
    await writeTextFile(new URL(`${slug}.html`, out), sitePageStub(slug));
    log(`wrote ${slug}.html (redirect to ${SITE_ORIGIN})`);
  }

  for (const slug of MOVED_TO_ROOT) {
    await writeTextFile(new URL(`${slug}.html`, pagesDir), sitePageStub(slug));
    log(`wrote docs/${slug}.html (redirect to ${SITE_ORIGIN})`);
  }
}

/** Writes a stub for the blog list and for every post. */
async function writeBlogStubs(out: URL, log: Log): Promise<void> {
  // The list page's address there is the folder, `blog/`.
  await mkdir(new URL("blog/", out), { recursive: true });
  for (const slug of BLOG_PAGES) {
    const path = slug === "index" ? "blog/" : `blog/${slug}.html`;
    await writeTextFile(
      new URL(`blog/${slug}.html`, out),
      movedStub(`${SITE_ORIGIN}/${path}`),
    );
    log(`wrote blog/${slug}.html (redirect to ${SITE_ORIGIN})`);
  }
}

/** Writes the sitemap of the docs site. */
async function writeSitemap(out: URL, log: Log): Promise<void> {
  await writeTextFile(
    new URL("sitemap.xml", out),
    sitemapXml(
      ALL_PAGES.map(({ slug }) => slug),
      // HAND_PAGES also feeds the sitemap of co-maintainer.com. The ones that
      // are only redirects here are not listed.
      HAND_PAGES.filter((page) => !SITE_PAGES.includes(page)),
      // Dates come from the sources in the repository's docs/ folder, also
      // for a test build, which writes elsewhere.
      (source) => gitLastModified(fileURLToPath(DEFAULT_OUT), source),
      [],
      { landing: false },
    ),
  );
  log("wrote sitemap.xml");
}

/** Builds every page, stub, and the sitemap into `outDir`. */
export async function buildDocs(options: BuildOptions = {}): Promise<void> {
  const out = options.outDir ?? DEFAULT_OUT;
  const downloadAssets = options.fetchAssets ?? true;
  const log = options.quiet ? () => {} : (line: string) => console.log(line);

  const assetsDir = new URL("assets/", out);
  const pagesDir = new URL("docs/", out);
  await mkdir(assetsDir, { recursive: true });
  await mkdir(pagesDir, { recursive: true });
  await writeSiteFiles(out, assetsDir, downloadAssets, log);
  const builtPages = await writeDocsPages(pagesDir, log);
  await writeLlmsFiles(out, builtPages, log);
  await writeRobotsAndRoot(out, log);
  await writeLegacyRedirects(out, log);
  await writeSitePageStubs(out, pagesDir, log);
  await writeBlogStubs(out, log);
  await writeSitemap(out, log);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  await buildDocs();
}
