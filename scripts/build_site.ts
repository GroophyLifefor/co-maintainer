/**
 * Build the co-maintainer.com site into site-dist/. Run: npm run site:build
 *
 * site-dist/ is what the web server serves, and what the design audits
 * (scripts/ds/) open in a browser. It holds:
 *
 *   site/                      the pages of the site and its own assets
 *   docs/blog/, docs/vs/       the posts and the comparison, as built by docs:build
 *   docs/assets/blog.css       the style sheet those pages use
 *   llms.txt, llms-full.txt, robots.txt, <indexnow key>.txt
 *                              taken from docs/ as they are
 *   sitemap.xml                the pages above, not the docs pages
 *
 * The documentation is published from docs/ on docs.co-maintainer.com and
 * nothing here writes to docs/. A link from the site into the docs
 * (`docs/init.html`, `../docs/init.html`, `https://co-maintainer.com/docs/init.html`)
 * points at that address.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  gitLastModified,
  HAND_PAGES,
  INDEXNOW_KEY,
  sitemapXml,
} from "./build_docs.ts";

const SOURCE = new URL("../site/", import.meta.url);
const DOCS = new URL("../docs/", import.meta.url);
const DEFAULT_OUT = new URL("../site-dist/", import.meta.url);

/** Where the documentation is published. */
export const DOCS_ORIGIN = "https://docs.co-maintainer.com";

/** Pages of site/ the sitemap lists besides the landing page and HAND_PAGES. */
const SITE_PAGES = [
  "enterprise",
  "pricing",
  "status",
  "security",
  "privacy",
  "changelog",
];

/** Folders of docs/ the site serves, copied with their links rewritten. */
const DOCS_FOLDERS = ["blog", "vs"];
/** Files of docs/ the site serves byte for byte. */
const DOCS_FILES = [
  "llms.txt",
  "llms-full.txt",
  "robots.txt",
  `${INDEXNOW_KEY}.txt`,
  "assets/blog.css",
];

const SEO_BLOCK = /<!-- seo:start -->[\s\S]*?<!-- seo:end -->/;
const CHANGELOG_BLOCK =
  /<!-- changelog:start -->[\s\S]*?<!-- changelog:end -->/;

/** How many of the newest releases changelog.html lists. */
export const CHANGELOG_RELEASES = 12;
const REPO_BLOB = "https://github.com/GroophyLifefor/co-maintainer/blob/main/";
const DOCS_LINK = /\b(href|src)="(?:\.\.\/)?docs\//g;
const ABSOLUTE_DOCS_LINK = /https:\/\/co-maintainer\.com\/docs\//g;

/** A page of the site with its links into the docs pointed at the docs site. */
export function docsLinks(html: string): string {
  return html
    .replace(DOCS_LINK, `$1="${DOCS_ORIGIN}/docs/`)
    .replace(ABSOLUTE_DOCS_LINK, `${DOCS_ORIGIN}/docs/`);
}

const FAQ_JSON_LD =
  /<script type="application\/ld\+json">(?:(?!<\/script>)[\s\S])*?"@type":"FAQPage"(?:(?!<\/script>)[\s\S])*?<\/script>\n?/g;

/** The landing page with the `seo` block of docs/index.html: docs:build keeps
 * that block current (version, date), so the copy here never goes stale. The
 * FAQPage markup is left out: the landing page shows no FAQ, and structured
 * data must match what a visitor can read. */
export function withSeoBlock(html: string, docsHtml: string): string {
  const block = docsHtml.match(SEO_BLOCK)?.[0]?.replace(FAQ_JSON_LD, "");
  return block ? html.replace(SEO_BLOCK, () => block) : html;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A relative link of CHANGELOG.md, as an address on the web: `docs/md/x.md#a`
 * is the docs page `x.html#a`, anything else in the repository its file on GitHub. */
function changelogHref(href: string): string {
  if (/^(https?:|mailto:|#)/.test(href)) return href;
  const doc = href.match(/^docs\/md\/([\w-]+)\.md(#.*)?$/);
  if (doc) return `${DOCS_ORIGIN}/docs/${doc[1]}.html${doc[2] ?? ""}`;
  if (href.startsWith("docs/")) return `${DOCS_ORIGIN}/${href}`;
  return `${REPO_BLOB}${href}`;
}

/** One line of CHANGELOG.md as inline HTML: `code`, **bold**, [text](link). A
 * code span longer than a short flag scrolls inside its line (`pg-long`). */
export function changelogInline(markdown: string): string {
  const parts = markdown.split(/(`[^`]+`)/);
  return parts
    .map((part, i) => {
      if (i % 2) {
        const code = part.slice(1, -1);
        const long = code.length > 28 ? ' class="pg-long"' : "";
        return `<code${long}>${escapeHtml(code)}</code>`;
      }
      return escapeHtml(part)
        .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
        .replace(
          /\[([^\]]+)\]\(([^)\s]+)\)/g,
          (_, text, href) =>
            `<a class="pg-a" href="${changelogHref(href).replaceAll('"', "&quot;")}">${text}</a>`,
        );
    })
    .join("");
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Whether `iso` is a day that exists: 2026-02-31 is not. */
function realDate(iso: string | undefined): boolean {
  if (!iso) return false;
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** `2026-12-17` as `17 December 2026`. */
export function longDate(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** The release articles of changelog.html: the newest `limit` numbered
 * releases of CHANGELOG.md, and Unreleased when it has entries. Each release
 * is `## [x.y.z] - date`, each group `### Added`, each entry a `- ` line. The
 * id of a release is `v0-7-53`, which the announcement bar links to. */
export function changelogHtml(
  markdown: string,
  limit = CHANGELOG_RELEASES,
): string {
  const releases: Array<{
    name: string;
    date?: string;
    groups: Array<{ title: string; items: string[] }>;
  }> = [];
  for (const line of markdown.split("\n")) {
    const release = line.match(/^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?/);
    if (release) {
      releases.push({ name: release[1], date: release[2], groups: [] });
      continue;
    }
    const current = releases.at(-1);
    if (!current) continue;
    const group = line.match(/^### (.+)/);
    if (group) {
      current.groups.push({ title: group[1].trim(), items: [] });
    } else if (line.startsWith("- ")) {
      current.groups.at(-1)?.items.push(line.slice(2));
    } else if (line.trim() && /^\s/.test(line)) {
      const items = current.groups.at(-1)?.items;
      if (items?.length) items[items.length - 1] += ` ${line.trim()}`;
    }
  }
  const shown = releases
    .filter((r) => r.groups.some((g) => g.items.length))
    .filter(
      (r) =>
        r.name === "Unreleased" ||
        (/^\d+\.\d+\.\d+$/.test(r.name) && realDate(r.date)),
    )
    .filter(
      (r, i, all) =>
        r.name === "Unreleased" ||
        all.filter((o) => o.name !== "Unreleased").indexOf(r) < limit,
    );
  return shown
    .map((r) => {
      const id =
        r.name === "Unreleased"
          ? "unreleased"
          : `v${r.name.replaceAll(".", "-")}`;
      const when = r.date
        ? `<time datetime="${r.date}">${longDate(r.date)}</time>`
        : '<span class="pg-when">Not in a numbered release yet</span>';
      const groups = r.groups
        .filter((g) => g.items.length)
        .map(
          (g) =>
            `<section><h3>${escapeHtml(g.title)}</h3><ul class="pg-list">${g.items
              .map((item) => `<li>${changelogInline(item)}</li>`)
              .join("")}</ul></section>`,
        )
        .join("");
      return `<article class="pg-rel" aria-labelledby="${id}"><div class="pg-rel-h"><h2 id="${id}">${escapeHtml(r.name)}</h2>${when}</div><div class="pg-rel-b">${groups}</div></article>`;
    })
    .join("");
}

/** changelog.html with the releases of CHANGELOG.md between its markers. */
export function withChangelog(html: string, markdown: string): string {
  return html.replace(
    CHANGELOG_BLOCK,
    () =>
      `<!-- changelog:start -->${changelogHtml(markdown)}<!-- changelog:end -->`,
  );
}

function htmlFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? htmlFiles(join(dir, entry.name), `${prefix}${entry.name}/`)
      : entry.name.endsWith(".html")
        ? [`${prefix}${entry.name}`]
        : [],
  );
}

function rewriteHtml(dir: string, files: readonly string[]): void {
  for (const file of files) {
    const path = join(dir, file);
    writeFileSync(path, docsLinks(readFileSync(path, "utf8")));
  }
}

/** Build `out` from `source` (site/) and `docs`, replacing what was there. */
export function buildSite(
  out: URL = DEFAULT_OUT,
  source: URL = SOURCE,
  docs: URL = DOCS,
): void {
  const outDir = fileURLToPath(out);
  const docsDir = fileURLToPath(docs);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(fileURLToPath(source), outDir, { recursive: true });

  for (const folder of DOCS_FOLDERS) {
    cpSync(join(docsDir, folder), join(outDir, folder), { recursive: true });
  }
  for (const file of DOCS_FILES) {
    mkdirSync(join(outDir, file, ".."), { recursive: true });
    cpSync(join(docsDir, file), join(outDir, file));
  }

  const landing = join(outDir, "index.html");
  const docsLanding = join(docsDir, "index.html");
  if (existsSync(landing) && existsSync(docsLanding)) {
    writeFileSync(
      landing,
      withSeoBlock(
        readFileSync(landing, "utf8"),
        readFileSync(docsLanding, "utf8"),
      ),
    );
  }
  const changelog = join(outDir, "changelog.html");
  const changelogMd = new URL("CHANGELOG.md", new URL("../", source));
  if (existsSync(changelog) && existsSync(changelogMd)) {
    writeFileSync(
      changelog,
      withChangelog(
        readFileSync(changelog, "utf8"),
        readFileSync(changelogMd, "utf8"),
      ),
    );
  }
  rewriteHtml(outDir, htmlFiles(outDir));

  writeFileSync(join(outDir, "sitemap.xml"), siteSitemap(source, docs));
}

/** sitemap.xml of the site: the landing page, its pages, the comparison, the
 * blog. A date is the last commit of the page's source, in site/ or docs/. */
export function siteSitemap(source: URL, docs: URL): string {
  const sourceDir = fileURLToPath(source);
  const docsDir = fileURLToPath(docs);
  const blog = readdirSync(join(docsDir, "blog"))
    .filter((name) => name.endsWith(".html"))
    .sort()
    .map((name) => ({
      path: name === "index.html" ? "blog/" : `blog/${name}`,
      date: gitLastModified(docsDir, `blog/${name}`),
    }));
  const lastmod = (page: string) =>
    existsSync(join(sourceDir, page))
      ? gitLastModified(sourceDir, page)
      : gitLastModified(docsDir, page);
  return sitemapXml([], [...SITE_PAGES, ...HAND_PAGES], lastmod, blog);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildSite();
  console.log("site-dist/ built from site/ and docs/");
}
