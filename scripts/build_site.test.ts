/** The site build and the tokens copy: what the design audits rely on. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSite, docsLinks, withSeoBlock } from "./build_site.ts";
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
