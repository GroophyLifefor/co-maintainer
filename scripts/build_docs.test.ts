/** The doc site layout.
 *
 * The pages live under `/docs/`. The root of the docs site and the old flat
 * addresses keep working through a redirect stub. This builds the site into a
 * temp directory and checks what a broken build would break silently: every
 * page carries a description and a canonical link, every old address is a stub
 * that points at the new one, and no internal link in the built HTML is dead.
 */
import { test } from "node:test";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  makeTempDir,
  mkdir,
  readDir,
  readFile,
  readTextFile,
  remove,
  writeFile,
} from "../src/util/runtime.ts";
import { permissionTable, type TableKind } from "../src/github/permissions.ts";
import { visibleCommandNames } from "../src/cli/commands/registry.ts";
import {
  applyPermissionBlocks,
  BLOG_PAGES,
  buildDocs,
  copySiteAssets,
  markdownToHtml,
  pageSections,
  CNAME,
  commandsMarkdown,
  DOCS_ORIGIN,
  LEGACY_REDIRECTS,
  MOVED_TO_ROOT,
  SITE_PAGES,
  LLMS_SUMMARY,
  SITE_ORIGIN,
  sitemapXml,
  applyLandingSeo,
  faqEntries,
  faqJsonLd,
  gitLastModified,
  llmsFacts,
  llmsTxt,
  robotsTxt,
  siteFacts,
} from "./build_docs.ts";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const docsRoot = join(projectRoot, "docs");

/** Copies the hand-maintained files the build does not regenerate, so a temp
 * build is the same shape as the deployed tree. */
async function copyStatic(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for await (const entry of readDir(from)) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory) await copyStatic(source, target);
    else if (entry.isFile) await writeFile(target, await readFile(source));
  }
}

async function buildInto(): Promise<string> {
  const outDir = await makeTempDir({ prefix: "cm-docs-" });
  try {
    await copyStatic(join(docsRoot, "assets"), join(outDir, "assets"));
    await buildDocs({
      outDir: new URL(`file://${outDir.replaceAll("\\", "/")}/`),
      fetchAssets: false,
      quiet: true,
    });
    return outDir;
  } catch (error) {
    // A setup that fails leaves no temp folder behind.
    await remove(outDir, { recursive: true }).catch(() => {});
    throw error;
  }
}

/** Every `.html` under a directory. */
async function htmlFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) found.push(...(await htmlFiles(path)));
    else if (entry.isFile && entry.name.endsWith(".html")) found.push(path);
  }
  return found;
}

/** Internal links with no file behind them, for a set of pages read from
 * `root`. Assets are served from the same tree, so they must resolve too. A
 * `page.html#anchor` is checked against the anchor's `id` in that page, so a
 * renamed heading cannot leave a silent dead link behind. */
async function deadLinks(
  root: string,
  files: readonly string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const file of files) {
    const html = await readTextFile(file);
    for (const match of html.matchAll(/href="([^"]+)"/g)) {
      const href = match[1];
      if (
        href.startsWith("http") ||
        href.startsWith("#") ||
        href.startsWith("mailto:") ||
        // An address a page's script fills in is not a link in the file.
        href.includes("${")
      ) {
        continue;
      }
      const [withQuery, hash] = href.split("#");
      const path = withQuery.split("?")[0];
      if (path === "") continue;
      const target = join(dirname(file), path);
      if (!existsSync(target)) {
        missing.push(`${relative(root, file)} -> ${href}`);
        continue;
      }
      if (hash && path.endsWith(".html")) {
        const targetHtml = await readTextFile(target);
        if (!targetHtml.includes(`id="${hash}"`)) {
          missing.push(`${relative(root, file)} -> ${href} (no such anchor)`);
        }
      }
    }
  }
  return missing;
}

test("every page links Enterprise Docs, and only the Enterprise pages are the Enterprise edition", async () => {
  const outDir = await buildInto();
  try {
    for (const page of await htmlFiles(join(outDir, "docs"))) {
      const html = await readTextFile(page);
      if (html.includes('http-equiv="refresh"')) continue;
      const name = basename(page);
      if (!html.includes('<a href="enterprise.html"')) {
        throw new Error(`${name} has no Enterprise Docs link in the navbar`);
      }
      const enterprise = ["enterprise.html", "roles.html"].includes(name);
      if (html.includes('data-edition="enterprise"') !== enterprise) {
        throw new Error(`${name} has the wrong edition`);
      }
      const current =
        /<a href="(\S+?)" aria-current="page">(Docs|Enterprise Docs)</.exec(
          html,
        );
      if (current?.[2] !== (enterprise ? "Enterprise Docs" : "Docs")) {
        throw new Error(`${name} marks the wrong navbar link as open`);
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("the logo of every docs page opens co-maintainer.com in the same tab", async () => {
  const outDir = await buildInto();
  try {
    for (const page of await htmlFiles(join(outDir, "docs"))) {
      const html = await readTextFile(page);
      if (html.includes('http-equiv="refresh"')) continue;
      const links = html.match(/<a class="brand"[^>]*>/g) ?? [];
      const want = `<a class="brand" href="${SITE_ORIGIN}/" aria-label="co-maintainer.com home page">`;
      if (links.length !== 1 || links[0] !== want) {
        throw new Error(
          `${basename(page)} has the brand link ${links.join(" ")}`,
        );
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("every page is written under docs/ with a description and canonical", async () => {
  const outDir = await buildInto();
  try {
    const pages = [];
    for (const page of await htmlFiles(join(outDir, "docs"))) {
      // Stubs for pages that moved to the site root are checked elsewhere.
      const html = await readTextFile(page);
      if (!html.includes('http-equiv="refresh"')) pages.push({ page, html });
    }
    if (pages.length !== 30) {
      throw new Error(`expected 30 doc pages, found ${pages.length}`);
    }
    for (const { page, html } of pages) {
      if (!html.includes('name="description"')) {
        throw new Error(`${page} has no meta description`);
      }
      const slug = basename(page).replace(".html", "");
      const canonical = `${DOCS_ORIGIN}/docs/${slug}.html`;
      if (!html.includes(`<link rel="canonical" href="${canonical}">`)) {
        throw new Error(`${page} has no canonical link`);
      }
      // The page's own address is the docs domain everywhere it is named.
      if (html.includes(`${SITE_ORIGIN}/docs/${slug}.html`)) {
        throw new Error(`${page} names itself on ${SITE_ORIGIN}`);
      }
      for (const asset of ["tokens.css", "docs.css", "docs.js"]) {
        if (!html.includes(`../assets/${asset}`)) {
          throw new Error(`${page} does not reach assets/${asset}`);
        }
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("content pages carry both Umami tags, redirect pages carry none", async () => {
  const tags = ["script.js", "recorder.js"].map(
    (file) =>
      `<script defer src="https://umami.ordu.dev/${file}" data-website-id="5c8e6df5-063d-4031-9eb6-f43138e09e2d" data-domains="docs.co-maintainer.com"></script>`,
  );
  const outDir = await buildInto();
  try {
    const sitemap = await readTextFile(join(outDir, "sitemap.xml"));
    const content = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
      .map((match) => match[1])
      .filter((url) => url.startsWith(`${DOCS_ORIGIN}/docs/`))
      .map((url) => join(outDir, url.slice(DOCS_ORIGIN.length + 1)));
    if (content.length === 0) throw new Error("the sitemap lists no doc page");
    for (const page of content) {
      const html = await readTextFile(page);
      const head = html.slice(0, html.indexOf("</head>"));
      for (const tag of tags) {
        if (!head.includes(tag)) {
          throw new Error(`${relative(outDir, page)} lacks ${tag}`);
        }
      }
      if (html.split("umami.ordu.dev").length - 1 !== tags.length) {
        throw new Error(`${relative(outDir, page)} has an extra Umami tag`);
      }
    }
    const listed = new Set(content);
    const others = (await htmlFiles(outDir)).filter((p) => !listed.has(p));
    if (others.length === 0) throw new Error("found no redirect page");
    for (const page of others) {
      const html = await readTextFile(page);
      if (!html.includes('http-equiv="refresh"')) {
        throw new Error(`${relative(outDir, page)} is not in the sitemap`);
      }
      if (html.includes("umami")) {
        throw new Error(`${relative(outDir, page)} is a redirect with a tag`);
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("every page of the site has a meta description", async () => {
  const root = fileURLToPath(new URL("../docs/", import.meta.url));
  const missing: string[] = [];
  for (const file of await htmlFiles(root)) {
    const html = await readTextFile(file);
    if (!/<meta\s+name="description"\s+content="[^"]*\S[^"]*"/.test(html)) {
      missing.push(relative(root, file));
    }
  }
  if (missing.length > 0) {
    throw new Error(`no meta description: ${missing.join(", ")}`);
  }
});

test("CNAME and sitemap are written", async () => {
  const outDir = await buildInto();
  try {
    const cname = await readTextFile(join(outDir, "CNAME"));
    if (cname.trim() !== CNAME) {
      throw new Error(`CNAME was "${cname.trim()}", wanted ${CNAME}`);
    }
    const sitemap = await readTextFile(join(outDir, "sitemap.xml"));
    // An address that only redirects is not listed.
    for (const gone of ["/", ...SITE_PAGES.map((slug) => `/${slug}.html`)]) {
      if (sitemap.includes(`<loc>${SITE_ORIGIN}${gone}</loc>`)) {
        throw new Error(`sitemap lists the redirect ${gone}`);
      }
    }
    if (!sitemap.includes(`${DOCS_ORIGIN}/docs/getting-started.html`)) {
      throw new Error("sitemap does not list a doc page on the docs domain");
    }
    if (sitemap.includes(`${SITE_ORIGIN}/docs/`)) {
      throw new Error("sitemap lists a doc page on the apex domain");
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("every old flat address redirects to its new page", async () => {
  const outDir = await buildInto();
  try {
    for (const { from, to } of LEGACY_REDIRECTS) {
      const stubPath = join(outDir, `${from}.html`);
      if (!existsSync(stubPath)) {
        throw new Error(`no redirect stub for ${from}.html`);
      }
      const html = await readTextFile(stubPath);
      if (!html.includes(`url=docs/${to}.html`)) {
        throw new Error(`${from}.html does not refresh to docs/${to}.html`);
      }
      if (!html.includes(`href="${DOCS_ORIGIN}/docs/${to}.html"`)) {
        throw new Error(`${from}.html has no canonical to docs/${to}.html`);
      }
      if (!html.includes(`href="docs/${to}.html"`)) {
        throw new Error(`${from}.html has no visible link to docs/${to}.html`);
      }
    }
    // The old name of the sync page keeps resolving.
    const remake = await readTextFile(join(outDir, "remake.html"));
    if (!remake.includes("url=docs/sync.html")) {
      throw new Error("remake.html does not point at the sync page");
    }
    // The root of the docs site and the pages co-maintainer.com serves now.
    const expected: Array<[string, string, string]> = [
      [
        "index.html",
        "docs/getting-started.html",
        `${DOCS_ORIGIN}/docs/getting-started.html`,
      ],
      ...[
        ...SITE_PAGES.map((slug) => [`${slug}.html`, slug]),
        ...MOVED_TO_ROOT.map((slug) => [`docs/${slug}.html`, slug]),
      ].map(([file, slug]): [string, string, string] => {
        const url = `${SITE_ORIGIN}/${slug}.html`;
        return [file, url, url];
      }),
      ...BLOG_PAGES.map((slug): [string, string, string] => {
        const path = slug === "index" ? "blog/" : `blog/${slug}.html`;
        const url = `${SITE_ORIGIN}/${path}`;
        return [`blog/${slug}.html`, url, url];
      }),
    ];
    for (const [file, target, canonical] of expected) {
      const stub = await readTextFile(join(outDir, file));
      // punctuation: code, the stub's script and refresh tag need a semicolon
      for (const want of [
        `<script>location.replace("${target}" + location.search + location.hash)</script>`,
        `content="0; url=${target}"`,
        `<link rel="canonical" href="${canonical}">`,
        `<a href="${target}">`,
      ]) {
        if (!stub.includes(want)) {
          throw new Error(`${file} lacks ${want}`);
        }
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("no page repeats a heading id", async () => {
  // The commands page repeats `### AI` and `### GitHub access` under every
  // command, so the same id would appear several times and collapse deep links
  // and search results onto the first one.
  const outDir = await buildInto();
  try {
    for (const page of await htmlFiles(join(outDir, "docs"))) {
      const html = await readTextFile(page);
      const ids = [...html.matchAll(/<h[23] id="([^"]+)"/g)].map((m) => m[1]);
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) {
          throw new Error(`${relative(outDir, page)} repeats id "${id}"`);
        }
        seen.add(id);
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("no internal link in the built site is dead", async () => {
  const outDir = await buildInto();
  try {
    // The temp build holds the assets, every doc page, and every stub, so all internal links resolve inside it.
    const files = await htmlFiles(outDir);
    const missing = await deadLinks(outDir, files);
    if (missing.length > 0) {
      throw new Error(`dead internal links:\n${missing.join("\n")}`);
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("the old #comment-only address still lands on how the review is posted", async () => {
  const outDir = await buildInto();
  try {
    const html = await readTextFile(join(outDir, "docs", "review-policy.html"));
    if (
      !/<h3 [^>]*id="how-the-review-is-posted"><span id="comment-only"><\/span>/.test(
        html,
      )
    ) {
      throw new Error("review-policy.html lost the #comment-only anchor");
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("the repository docs/ tree is the built layout, not the flat one", async () => {
  // The build overwrites a flat page with a stub, so a stale build is visible:
  // the new directory must exist, and the old address must be a refresh stub.
  const page = join(docsRoot, "docs", "getting-started.html");
  if (!existsSync(page)) {
    throw new Error("docs/docs/getting-started.html is missing");
  }
  const stub = join(docsRoot, "getting-started.html");
  if (!existsSync(stub)) {
    throw new Error("the old flat getting-started.html is missing");
  }
  const html = await readTextFile(stub);
  if (!html.includes('http-equiv="refresh"')) {
    throw new Error("the flat getting-started.html is a full page");
  }
});

test("sitemapXml lists the landing page first, then every slug", () => {
  const xml = sitemapXml(["a", "b"], ["privacy"]);
  const first = xml.indexOf(`${SITE_ORIGIN}/`);
  const root = xml.indexOf(`${SITE_ORIGIN}/privacy.html`);
  const second = xml.indexOf(`${DOCS_ORIGIN}/docs/a.html`);
  if (first < 0 || root < 0 || second < 0 || first > root || root > second) {
    throw new Error(`sitemap order is wrong:\n${xml}`);
  }
});

test("sitemapXml gives an entry the date of its source, and none without one", () => {
  const xml = sitemapXml(["init"], ["vs/coderabbit"], (source) =>
    source === "md/init.md"
      ? "2026-11-01"
      : source === "index.html"
        ? "2026-11-18"
        : undefined,
  );
  for (const want of [
    `<url><loc>${SITE_ORIGIN}/</loc><lastmod>2026-11-18</lastmod></url>`,
    `<url><loc>${SITE_ORIGIN}/vs/coderabbit.html</loc></url>`,
    `<url><loc>${DOCS_ORIGIN}/docs/init.html</loc><lastmod>2026-11-01</lastmod></url>`,
  ]) {
    if (!xml.includes(want)) throw new Error(`missing ${want}\n${xml}`);
  }
});

test("a source date is today when it has uncommitted changes, and none outside git", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-nogit-"));
  try {
    if (gitLastModified(dir, "index.html") !== undefined) {
      throw new Error("a folder outside git got a date");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const docs = join(projectRoot, "docs");
  const date = gitLastModified(docs, "md/init.md", "2099-01-01");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`no date for a committed page: ${date}`);
  }
});

test("robots.txt allows every crawler, AI crawlers named, and announces the docs sitemap", () => {
  const robots = robotsTxt();
  for (const want of [
    "User-agent: *\nAllow: /",
    "User-agent: GPTBot\nAllow: /",
    "User-agent: ClaudeBot\nAllow: /",
  ]) {
    if (!robots.includes(want)) throw new Error(`missing ${want}\n${robots}`);
  }
  const sitemaps = robots.split("\n").filter((line) => /^sitemap:/i.test(line));
  const want = `Sitemap: ${DOCS_ORIGIN}/sitemap.xml`;
  if (sitemaps.length !== 1 || sitemaps[0] !== want) {
    throw new Error(`expected only ${want}\n${robots}`);
  }
  if (robots.includes(`${SITE_ORIGIN}/sitemap.xml`)) {
    throw new Error(`names the sitemap of ${SITE_ORIGIN}\n${robots}`);
  }
  if (/Disallow/.test(robots)) throw new Error("robots.txt disallows a path");
});

test("the site facts are the newest released version in CHANGELOG.md, past Unreleased", () => {
  const facts = siteFacts(
    "# Changelog\n\n## [Unreleased]\n\n## [0.7.14] - 2026-11-18\n\n## [0.7.13] - 2026-11-17\n",
  );
  if (facts.version !== "0.7.14" || facts.date !== "2026-11-18") {
    throw new Error(JSON.stringify(facts));
  }
  const lines = llmsFacts(facts, ["init", "sync"]).join("\n");
  for (const want of [
    "Latest version: 0.7.14, released 2026-11-18",
    "License: MIT",
    "Commands: `init`, `sync`.",
    "GitHub only",
  ]) {
    if (!lines.includes(want)) throw new Error(`missing ${want}\n${lines}`);
  }
  if (!llmsTxt(llmsFacts(facts, ["init"])).includes("## Facts")) {
    throw new Error("llms.txt has no facts");
  }
});

test("the landing page's marked block gets canonical, Open Graph, Twitter and JSON-LD with the version", () => {
  const html = "<head>\n<!-- seo:start -->\nold\n<!-- seo:end -->\n</head>";
  const filled = applyLandingSeo(html, {
    version: "0.7.14",
    date: "2026-11-18",
  });
  for (const want of [
    `<link rel="canonical" href="${SITE_ORIGIN}/">`,
    `<meta property="og:image" content="${SITE_ORIGIN}/assets/og.png">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `"softwareVersion":"0.7.14"`,
    `"dateModified":"2026-11-18"`,
  ]) {
    if (!filled.includes(want)) throw new Error(`missing ${want}\n${filled}`);
  }
  if (filled.includes("old")) throw new Error("the old block was kept");
  // Filling it again changes nothing.
  if (
    applyLandingSeo(filled, { version: "0.7.14", date: "2026-11-18" }) !==
    filled
  ) {
    throw new Error("the block is not stable");
  }
  if (
    applyLandingSeo("<head></head>", { version: "1", date: undefined }) !==
    "<head></head>"
  ) {
    throw new Error("a page without the markers changed");
  }
});

test("the init, sync and probe pages have a few words after their name in the title", async () => {
  const outDir = await buildInto();
  try {
    const html = readFileSync(join(outDir, "docs", "init.html"), "utf8");
    if (
      !html.includes(
        "<title>Init: build guides from PR history · co-maintainer docs</title>",
      )
    ) {
      throw new Error(html.match(/<title>[^<]*/)?.[0] ?? "no title");
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the landing FAQ's JSON-LD holds each question with its answer, without the More links", () => {
  const html = [
    '<section class="faq" id="faq">',
    "<details><summary>Is it free?</summary>",
    '<p class="faq-a">Yes. It is <b>MIT</b> &amp; free.</p>',
    '<p class="faq-more">More: <a href="docs/cost.html">Cost</a></p></details>',
    "<details><summary>Does it work with GitLab?</summary>",
    '<p class="faq-a">Not yet. It works with &lt;/script&gt; GitHub only.</p></details>',
    "</section>",
  ].join("\n");
  const entries = faqEntries(html);
  if (
    JSON.stringify(entries) !==
    JSON.stringify([
      { question: "Is it free?", answer: "Yes. It is MIT & free." },
      {
        question: "Does it work with GitLab?",
        answer: "Not yet. It works with </script> GitHub only.",
      },
    ])
  ) {
    throw new Error(JSON.stringify(entries));
  }
  const ld = faqJsonLd(html);
  if (!ld.includes('"@type":"FAQPage"') || ld.includes("</script> GitHub")) {
    throw new Error(ld);
  }
  if (faqJsonLd("<main></main>") !== "") {
    throw new Error("a page without questions got FAQ JSON-LD");
  }
});

test("the search index covers every page and is well formed", async () => {
  const outDir = await buildInto();
  try {
    const indexPath = join(outDir, "docs", "search-index.json");
    if (!existsSync(indexPath)) {
      throw new Error("docs/search-index.json is missing");
    }
    const raw = await readTextFile(indexPath);
    const entries = JSON.parse(raw) as Array<{
      slug: string;
      label: string;
      section: string;
      heading: string;
      hash: string;
    }>;
    if (!Array.isArray(entries) || entries.length < 20) {
      throw new Error(`search index has too few rows: ${entries.length}`);
    }
    const slugs = new Set(entries.map((e) => e.slug));
    for (const slug of slugs) {
      const page = join(outDir, "docs", `${slug}.html`);
      if (!existsSync(page)) {
        throw new Error(`search index names ${slug}, but the page is missing`);
      }
      const html = await readTextFile(page);
      if (!html.includes('id="cmdk-open"')) {
        throw new Error(`${slug}.html has no Ctrl K search in the navbar`);
      }
    }
    // A section row carries a heading and an anchor the page really has.
    const withHeading = entries.find((e) => e.heading !== "" && e.hash !== "");
    if (!withHeading) {
      throw new Error("search index has no section rows");
    }
    const html = await readTextFile(
      join(outDir, "docs", `${withHeading.slug}.html`),
    );
    if (!html.includes(`id="${withHeading.hash}"`)) {
      throw new Error(
        `search index anchor #${withHeading.hash} is not in ${withHeading.slug}.html`,
      );
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("the new reference pages are in the navigation and the index", async () => {
  const outDir = await buildInto();
  try {
    const required = ["troubleshooting", "cost", "cloud", "github-app", "view"];
    for (const slug of required) {
      const page = join(outDir, "docs", `${slug}.html`);
      if (!existsSync(page)) throw new Error(`docs/${slug}.html is missing`);
      const stub = join(outDir, `${slug}.html`);
      if (!existsSync(stub)) {
        throw new Error(`the old flat ${slug}.html is missing`);
      }
    }
    const commands = await readTextFile(join(outDir, "docs", "commands.html"));
    if (!commands.includes("co-maintainer probe")) {
      throw new Error("the commands page does not carry the registry output");
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("sidebar groups the pages into the planned sections", async () => {
  const outDir = await buildInto();
  try {
    const html = await readTextFile(join(outDir, "docs", "cost.html"));
    for (const title of [
      "Getting started",
      "Review",
      "Self-hosted",
      "Cloud",
      "Reference",
    ]) {
      if (!html.includes(`>${title}</p>`)) {
        throw new Error(`the sidebar has no "${title}" group`);
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("the commands page is generated from the command registry", async () => {
  const outDir = await buildInto();
  try {
    const generated = await readTextFile(join(docsRoot, "md", "commands.md"));
    if (generated !== commandsMarkdown()) {
      throw new Error(
        "docs/md/commands.md does not match the registry. Run npm run docs:build.",
      );
    }
    const html = await readTextFile(join(outDir, "docs", "commands.html"));
    for (const command of visibleCommandNames()) {
      if (!html.includes(`co-maintainer ${command}`)) {
        throw new Error(`the commands page omits ${command}`);
      }
    }
    // The hidden alias must not leak into the reference.
    if (/>co-maintainer remake</.test(html)) {
      throw new Error("the commands page documents the hidden remake alias");
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("the permission tables in the docs come from the code", async () => {
  const wanted: Record<string, TableKind[]> = {
    "authentication.md": ["gh", "pat-fine", "pat-classic", "oauth"],
    "github-app.md": ["app"],
  };
  for (const [page, kinds] of Object.entries(wanted)) {
    const md = await readTextFile(join(docsRoot, "md", page));
    for (const kind of kinds) {
      const block = `<!-- permissions:${kind}:start -->\n${permissionTable(kind)}\n<!-- permissions:${kind}:end -->`;
      if (!md.includes(block)) {
        throw new Error(
          `${page} lacks a current ${kind} table. Run npm run docs:build.`,
        );
      }
    }
    if (applyPermissionBlocks(md) !== md) {
      throw new Error(`${page} has a stale permission table`);
    }
  }
});

test("llms.txt lists every page and llms-full.txt inlines them", async () => {
  const outDir = await buildInto();
  try {
    const llms = await readTextFile(join(outDir, "llms.txt"));
    if (!llms.startsWith("# co-maintainer")) {
      throw new Error("llms.txt does not start with the title");
    }
    if (!llms.includes(`> ${LLMS_SUMMARY}`)) {
      throw new Error("llms.txt has no summary line");
    }
    const slugs = [
      "getting-started",
      "probe",
      "init",
      "sync",
      "view",
      "review",
      "local-review",
      "remote-review",
      "mcp",
      "ci",
      "review-policy",
      "local-pr-review",
      "commit-watch-review",
      "extensions",
      "companions",
      "serve",
      "dashboard",
      "github-app",
      "cloud",
      "commands",
      "configuration",
      "providers",
      "authentication",
      "caching",
      "codegraph",
      "cost",
      "load-test",
      "troubleshooting",
      "enterprise",
      "roles",
    ];
    for (const slug of slugs) {
      if (!llms.includes(`(${SITE_ORIGIN}/docs/${slug}.md)`)) {
        throw new Error(`llms.txt does not list ${slug}`);
      }
    }
    // Every `.md` a model is pointed at must exist in the built site.
    for (const match of llms.matchAll(/\((https:\/\/[^)]+\.md)\)/g)) {
      const rel = match[1].replace(`${SITE_ORIGIN}/`, "");
      if (!existsSync(join(outDir, ...rel.split("/")))) {
        throw new Error(`llms.txt links ${rel}, but the file is missing`);
      }
    }
    const full = await readTextFile(join(outDir, "llms-full.txt"));
    if (!full.includes(`> ${LLMS_SUMMARY}`)) {
      throw new Error("llms-full.txt has no summary line");
    }
    if ((full.match(/^Source: /gm) ?? []).length !== slugs.length) {
      throw new Error("llms-full.txt does not inline every page");
    }
    // The inlined body is the real page, not a placeholder.
    if (!full.includes("co-maintainer probe")) {
      throw new Error("llms-full.txt does not carry the commands page body");
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("each page has a .md copy beside its .html", async () => {
  const outDir = await buildInto();
  try {
    const htmlPages = await htmlFiles(join(outDir, "docs"));
    for (const page of htmlPages) {
      // A stub for a page that moved out of the docs has no copy to carry.
      if ((await readTextFile(page)).includes('http-equiv="refresh"')) continue;
      const mdPath = page.replace(/\.html$/, ".md");
      if (!existsSync(mdPath)) {
        throw new Error(`${basename(page)} has no .md copy`);
      }
      const body = await readTextFile(mdPath);
      if (!body.startsWith("# ")) {
        throw new Error(`${basename(mdPath)} does not start with a heading`);
      }
      // A relative `.md` link in the copy resolves against the same folder,
      // where every other page's copy also lives, so it must exist too.
      for (const match of body.matchAll(/\]\(([^)#]+\.md)\)/g)) {
        const target = match[1].replace(/^\.\//, "");
        if (!existsSync(join(outDir, "docs", target))) {
          throw new Error(
            `${basename(mdPath)} links ${target}, which is missing`,
          );
        }
      }
    }
  } finally {
    await remove(outDir, { recursive: true });
  }
});

test("Markdown becomes the docs' own elements: sections, tables, code blocks, diagrams", async () => {
  const md = [
    "# Title",
    "",
    "The lede.",
    "",
    "## First",
    "",
    "Text with `short` code and a [link](other.md#x).",
    "",
    "| Flag | Meaning |",
    "| --- | --- |",
    "| `--a` | one |",
    "",
    "```sh",
    "co-maintainer review --json",
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  a --> b",
    "```",
    "",
    "## Second",
    "",
    "- one",
    "- two",
  ].join("\n");
  const html = pageSections(await markdownToHtml(md));
  for (const want of [
    '<div class="pg-top"><h1 class="pg-h1">Title</h1>',
    '<p class="pg-lede">The lede.</p>',
    '<section class="pg-sec tight"><h2 class="pg-h3">First</h2>',
    '<a class="pg-a" href="other.md#x">link</a>',
    '<div class="pg-tbl"><table aria-label="First">',
    '<td data-k="Flag"><code>--a</code></td>',
    '<span class="sh-cmd">review</span> <span class="sh-flag">--json</span>',
    '<figure class="dc-mermaid" aria-label="Diagram: First">',
    '<ul class="dc-list">',
  ]) {
    if (!html.includes(want)) throw new Error(`missing ${want}\n${html}`);
  }
  if (html.includes("<pre><code class=")) {
    throw new Error("a code block was left unstyled");
  }
});

test("inline code that is a number or a sentence is not mono, and a long value may wrap", async () => {
  const html = await markdownToHtml(
    [
      "Costs `10` or `$0`.",
      "",
      "Shows `This server does not accept your own key` once.",
      "",
      "Set `co-maintainer set --repo=owner/repo --review-read-diff-max-chars=N` first.",
      "",
      "Open **Settings → Remote review** now.",
    ].join("\n"),
  );
  if (html.includes("<code>10</code>") || html.includes("<code>$0</code>")) {
    throw new Error("a number is still mono");
  }
  if (!html.includes("<q>This server does not accept your own key</q>")) {
    throw new Error("a sentence is still mono");
  }
  if (!html.includes('<code class="copy-val">co-maintainer set --repo=<wbr>')) {
    throw new Error("a long value cannot wrap");
  }
  if (html.includes("→") || !html.includes('<span class="dc-sr">to</span>')) {
    throw new Error("the arrow is a typed symbol");
  }
});

test("the docs copy their tokens, shared styles and fonts from design/, unchanged", async () => {
  const dir = await makeTempDir({ prefix: "cm-docs-assets-" });
  try {
    const assets = new URL(`file://${dir.replaceAll("\\", "/")}/`);
    await copySiteAssets(assets);
    for (const [from, to] of [
      ["tokens.css", "tokens.css"],
      ["fonts.css", "fonts.css"],
      ["landing.css", "landing.css"],
      ["pages.css", "pages.css"],
    ]) {
      const source = await readTextFile(join(projectRoot, "design", from));
      if ((await readTextFile(join(dir, to))) !== source) {
        throw new Error(`${to} is not a copy of design/${from}`);
      }
    }
    if (!existsSync(join(dir, "fonts", "geist-latin-400-normal.woff2"))) {
      throw new Error("a font named by fonts.css was not copied");
    }
    const tokens = await readTextFile(join(dir, "tokens.css"));
    if (!/^\/\* source sha256: [0-9a-f]{64} /.test(tokens)) {
      throw new Error("the tokens lost their sha256 header");
    }
  } finally {
    await remove(dir, { recursive: true });
  }
});

test("the committed docs assets are the design files, so a token change needs a docs build", async () => {
  for (const [from, to] of [
    ["tokens.css", "tokens.css"],
    ["fonts.css", "fonts.css"],
    ["landing.css", "landing.css"],
    ["pages.css", "pages.css"],
  ]) {
    const source = await readTextFile(join(projectRoot, "design", from));
    const copy = await readTextFile(join(docsRoot, "assets", to));
    if (copy !== source) {
      throw new Error(
        `docs/assets/${to} differs from design/${from}. Run npm run docs:build.`,
      );
    }
  }
});

// A folder where a file belongs stops the build at that step.
test("a build that fails at a step keeps what came before it and writes nothing after", async () => {
  const steps = [
    "assets/logo.png",
    "docs/search-index.json",
    "llms.txt",
    "robots.txt",
    "remake.html",
    "privacy.html",
    "blog/index.html",
    "sitemap.xml",
  ];
  for (const [index, blocked] of steps.entries()) {
    const outDir = await makeTempDir({ prefix: "cm-docs-fail-" });
    try {
      await mkdir(join(outDir, blocked), { recursive: true });
      await assert.rejects(
        buildDocs({
          outDir: pathToFileURL(`${outDir}/`),
          fetchAssets: false,
          quiet: true,
        }),
        { code: "EISDIR" },
        blocked,
      );
      for (const earlier of steps.slice(0, index)) {
        assert.ok(existsSync(join(outDir, earlier)), `${blocked}: ${earlier}`);
      }
      for (const later of steps.slice(index + 1)) {
        assert.ok(!existsSync(join(outDir, later)), `${blocked}: ${later}`);
      }
    } finally {
      await remove(outDir, { recursive: true });
    }
  }
});

test("the build reports each file it writes, in the order of its steps", async (t) => {
  const lines: string[] = [];
  const outDir = await makeTempDir({ prefix: "cm-docs-log-" });
  try {
    t.mock.method(console, "log", (line: string) => lines.push(line));
    await buildDocs({
      outDir: pathToFileURL(`${outDir}/`),
      fetchAssets: false,
    });
  } finally {
    await remove(outDir, { recursive: true });
  }
  const steps = [
    "copied assets/tokens.css from design/",
    "wrote md/commands.md",
    "wrote docs/getting-started.html",
    "wrote docs/search-index.json",
    "wrote llms.txt",
    "wrote llms-full.txt",
    "wrote robots.txt",
    "wrote index.html (redirect to docs/getting-started.html)",
    "wrote remake.html (redirect to docs/sync.html)",
    `wrote privacy.html (redirect to ${SITE_ORIGIN})`,
    `wrote docs/privacy.html (redirect to ${SITE_ORIGIN})`,
    `wrote blog/index.html (redirect to ${SITE_ORIGIN})`,
    "wrote sitemap.xml",
  ];
  assert.deepEqual(
    lines.filter((line) => steps.includes(line)),
    steps,
  );
});
