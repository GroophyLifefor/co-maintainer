import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { INDEXNOW_KEY, SITE_ORIGIN } from "./build_docs.ts";
import { buildSite } from "./build_site.ts";
import {
  changedUrls,
  sentFiles,
  sitemapUrls,
  sourceFile,
  submit,
  waitUntilLive,
} from "./indexnow.ts";

const answering =
  (status: number, body = ""): typeof fetch =>
  async () =>
    new Response(body, { status });

test("every sitemap address has a built file behind it", () => {
  const out = mkdtempSync(join(tmpdir(), "indexnow-"));
  try {
    buildSite(pathToFileURL(`${out}/`));
    const urls = sitemapUrls(readFileSync(join(out, "sitemap.xml"), "utf8"));
    assert.ok(urls.length > 0);
    for (const url of urls) {
      const file = sourceFile(url).replace(/^site-dist\//, "");
      assert.ok(existsSync(join(out, file)), file);
    }
    const key = readFileSync(join(out, `${INDEXNOW_KEY}.txt`), "utf8");
    assert.equal(key.trim(), INDEXNOW_KEY);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the files an rsync run sent are read from its itemized output", () => {
  const log = [
    ">f.st...... index.html",
    ">f+++++++++ blog/new.html",
    ".d..t...... blog/",
    "*deleting   docs/old.html",
    "cd+++++++++ vs/",
  ].join("\n");
  assert.deepEqual(
    [...sentFiles(log)],
    ["site-dist/index.html", "site-dist/blog/new.html"],
  );
});

test("only the addresses of changed files are reported, once each", () => {
  const home = `${SITE_ORIGIN}/`;
  const blog = `${SITE_ORIGIN}/blog/`;
  const trust = `${SITE_ORIGIN}/trust.html`;
  const changed = new Set([
    "site-dist/index.html",
    "site-dist/blog/index.html",
  ]);
  assert.deepEqual(changedUrls([home, blog, trust, home], changed), [
    home,
    blog,
  ]);
});

test("a page is live once the site serves the committed text", async () => {
  await waitUntilLive(SITE_ORIGIN, "new", answering(200, "new"), 0);
  await assert.rejects(
    waitUntilLive(SITE_ORIGIN, "new", answering(200, "old"), 0),
  );
});

test("200 and 202 pass, any other answer fails", async () => {
  assert.equal(await submit([SITE_ORIGIN], answering(200)), 200);
  assert.equal(await submit([SITE_ORIGIN], answering(202)), 202);
  await assert.rejects(submit([SITE_ORIGIN], answering(422)), /422/);
});
