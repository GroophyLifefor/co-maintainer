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
const DOCS_LINK = /\b(href|src)="(?:\.\.\/)?docs\//g;
const ABSOLUTE_DOCS_LINK = /https:\/\/co-maintainer\.com\/docs\//g;

/** A page of the site with its links into the docs pointed at the docs site. */
export function docsLinks(html: string): string {
  return html
    .replace(DOCS_LINK, `$1="${DOCS_ORIGIN}/docs/`)
    .replace(ABSOLUTE_DOCS_LINK, `${DOCS_ORIGIN}/docs/`);
}

/** The landing page with the `seo` block of docs/index.html: docs:build keeps
 * that block current (version, date, FAQ), so the copy here never goes stale. */
export function withSeoBlock(html: string, docsHtml: string): string {
  const block = docsHtml.match(SEO_BLOCK)?.[0];
  return block ? html.replace(SEO_BLOCK, () => block) : html;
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
  return sitemapXml([], ["privacy", ...HAND_PAGES], lastmod, blog);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildSite();
  console.log("site-dist/ built from site/ and docs/");
}
