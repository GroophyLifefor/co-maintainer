/** The site build and the tokens copy: what the design audits rely on. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildSite,
  changelogHtml,
  changelogInline,
  docsLinks,
  longDate,
  withSeoBlock,
} from "./build_site.ts";
// @ts-expect-error a plain .mjs audit with no type declarations
import { tokenProblems } from "./ds/check-tokens.mjs";

const site = new URL("../site/", import.meta.url);

test("site/tokens.css starts with the sha256 of the rest of the file", () => {
  const text = readFileSync(new URL("tokens.css", site), "utf8");
  assert.deepEqual(tokenProblems(text), []);
  const [first, ...rest] = text.split("\n");
  const hash = createHash("sha256").update(rest.join("\n")).digest("hex");
  assert.match(first, new RegExp(`^/\\* source sha256: ${hash}\\b`));
});

test("an edited copy of the tokens is reported", () => {
  const text = readFileSync(new URL("tokens.css", site), "utf8");
  assert.equal(tokenProblems(text.replace("--bg:", "--bg-x:")).length, 1);
  assert.equal(tokenProblems("/* no hash here */\n:root {}").length, 1);
});

test("the build copies pages, tokens and fonts, and replaces the old output", () => {
  const out = mkdtempSync(join(tmpdir(), "site-build-"));
  try {
    const dest = pathToFileURL(`${out}/`);
    buildSite(dest);
    for (const f of [
      "ds.html",
      "tokens.css",
      "fonts.css",
      "fonts/geist-latin-400-normal.woff2",
    ])
      assert.ok(existsSync(join(out, f)), f);
    buildSite(dest);
    assert.ok(existsSync(join(out, "ds.html")));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the build serves the blog, the comparison and the files of docs/ as they are", () => {
  const out = mkdtempSync(join(tmpdir(), "site-build-"));
  const docs = new URL("../docs/", import.meta.url);
  try {
    buildSite(pathToFileURL(`${out}/`));
    for (const f of [
      "llms.txt",
      "llms-full.txt",
      "robots.txt",
      "assets/blog.css",
    ])
      assert.equal(
        readFileSync(join(out, f), "utf8"),
        readFileSync(new URL(f, docs), "utf8"),
        f,
      );
    for (const f of [
      "index.html",
      "privacy.html",
      "trust.html",
      "why-should-i-choose-it.html",
      "vs/coderabbit.html",
      "blog/index.html",
      "sitemap.xml",
    ])
      assert.ok(existsSync(join(out, f)), f);
    const sitemap = readFileSync(join(out, "sitemap.xml"), "utf8");
    assert.doesNotMatch(sitemap, /co-maintainer\.com\/docs\//);
    assert.match(sitemap, /co-maintainer\.com\/blog\//);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a link into the docs points at the docs site, other links stay", () => {
  const html = [
    '<a href="docs/init.html">',
    '<a href="../docs/init.html?utm=1">',
    '<a href="privacy.html">',
    '<a href="https://co-maintainer.com/docs/init.html">',
  ].join("\n");
  assert.equal(
    docsLinks(html),
    [
      '<a href="https://docs.co-maintainer.com/docs/init.html">',
      '<a href="https://docs.co-maintainer.com/docs/init.html?utm=1">',
      '<a href="privacy.html">',
      '<a href="https://docs.co-maintainer.com/docs/init.html">',
    ].join("\n"),
  );
});

test("the landing page takes the seo block of docs/index.html", () => {
  const block = "<!-- seo:start -->new<!-- seo:end -->";
  assert.equal(
    withSeoBlock("a<!-- seo:start -->old<!-- seo:end -->b", `x${block}y`),
    `a${block}b`,
  );
  assert.equal(withSeoBlock("no block", block), "no block");
});

test("the landing page keeps no FAQPage markup, it shows no FAQ", () => {
  const app =
    '<script type="application/ld+json">{"@type":"SoftwareApplication"}</script>';
  const faq =
    '<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[]}</script>';
  const docs = `<!-- seo:start -->\n${app}\n${faq}\n<!-- seo:end -->`;
  const out = withSeoBlock("<!-- seo:start --><!-- seo:end -->", docs);
  assert.ok(out.includes("SoftwareApplication"));
  assert.ok(!out.includes("FAQPage"));
});

const CHANGELOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "## [0.7.2] - 2026-12-17",
  "",
  "### Added",
  "",
  "- **A flag.** It takes `--exclude='**/drizzle/meta/*.json'` and <b>text</b>. (#9)",
  "",
  "### Fixed",
  "",
  "- **One.** Wrapped",
  "  on two lines, see [Review](docs/md/review.md#rules).",
  "",
  "## [0.7.1] - 2026-12-01",
  "",
  "### Changed",
  "",
  "- **Older.** Text.",
].join("\n");

test("the changelog page lists the releases of CHANGELOG.md, newest first", () => {
  const html = changelogHtml(CHANGELOG);
  assert.doesNotMatch(html, /Unreleased/, "an empty Unreleased is left out");
  assert.ok(html.indexOf('id="v0-7-2"') < html.indexOf('id="v0-7-1"'));
  assert.match(html, /<time datetime="2026-12-17">17 December 2026<\/time>/);
  assert.match(html, /<h3>Added<\/h3>.*<h3>Fixed<\/h3>/s);
  assert.match(html, /<b>A flag\.<\/b>/);
  assert.match(
    html,
    /&lt;b&gt;text&lt;\/b&gt;/,
    "markup in an entry is escaped",
  );
  assert.match(html, /Wrapped on two lines/);
  assert.equal(changelogHtml(CHANGELOG, 1).includes('id="v0-7-1"'), false);
});

test("the changelog page links to the docs site and shows long code scrolling", () => {
  assert.equal(
    changelogInline("see [Review](docs/md/review.md#rules)"),
    'see <a class="pg-a" href="https://docs.co-maintainer.com/docs/review.html#rules">Review</a>',
  );
  assert.match(
    changelogInline("`--exclude='**/drizzle/meta/*.json'`"),
    /<code class="pg-long">/,
  );
  assert.equal(changelogInline("`--a`"), "<code>--a</code>");
  assert.equal(longDate("2026-12-04"), "4 December 2026");
});

test("every changelog address a page links to exists in the built changelog", () => {
  const out = mkdtempSync(join(tmpdir(), "site-build-"));
  try {
    buildSite(pathToFileURL(`${out}/`));
    const changelog = readFileSync(join(out, "changelog.html"), "utf8");
    assert.match(changelog, /<article class="pg-rel"/);
    for (const page of ["index.html", "enterprise.html"]) {
      const html = readFileSync(join(out, page), "utf8");
      for (const [, id] of html.matchAll(/href="changelog\.html#([^"]+)"/g))
        assert.ok(changelog.includes(`id="${id}"`), `${page} -> #${id}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the sitemap lists every page of the site", () => {
  const out = mkdtempSync(join(tmpdir(), "site-build-"));
  try {
    buildSite(pathToFileURL(`${out}/`));
    const sitemap = readFileSync(join(out, "sitemap.xml"), "utf8");
    for (const page of [
      "enterprise",
      "pricing",
      "status",
      "security",
      "privacy",
      "trust",
      "changelog",
    ])
      assert.match(sitemap, new RegExp(`co-maintainer\\.com/${page}\\.html`));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the changelog leaves out a release with an impossible date and escapes a link", () => {
  const html = changelogHtml(
    [
      "## [0.7.9] - 2026-02-31",
      "### Added",
      '- **Bad.** [x](https://a.b/"onmouseover="alert(1))',
      "## [0.7.8] - 2026-02-01",
      "### Added",
      "- **Good.** Text",
    ].join("\n"),
  );
  assert.doesNotMatch(html, /0\.7\.9/);
  assert.match(html, /0\.7\.8/);
  assert.doesNotMatch(
    changelogInline('[x](https://a.b/"onmouseover="y)'),
    /"onmouseover/,
  );
});

test("a link with a query keeps its ampersand once, and a month 13 is skipped without a crash", () => {
  assert.match(
    changelogInline("[x](https://a.b/?p=1&q=2)"),
    /href="https:\/\/a\.b\/\?p=1&amp;q=2"/,
  );
  assert.doesNotMatch(
    changelogHtml("## [0.7.9] - 2026-13-01\n### Added\n- **A.** b"),
    /0\.7\.9/,
  );
});

test("a release name that is not a version never reaches an id attribute", () => {
  const html = changelogHtml(
    '## [x" onfocus="y] - 2026-01-01\n### Added\n- **A.** b',
  );
  assert.doesNotMatch(html, /onfocus/);
});
