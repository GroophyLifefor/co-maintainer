import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { INDEXNOW_KEY, SITE_ORIGIN } from "./build_docs.ts";
import {
  changedUrls,
  sitemapUrls,
  sourceFile,
  submit,
  waitUntilLive,
} from "./indexnow.ts";

const answering =
  (status: number, body = ""): typeof fetch =>
  async () =>
    new Response(body, { status });

test("every sitemap address has a committed file behind it", () => {
  const sitemap = new URL("../docs/sitemap.xml", import.meta.url);
  const urls = sitemapUrls(readFileSync(sitemap, "utf8"));
  assert.ok(urls.length > 0);
  for (const url of urls) {
    assert.ok(existsSync(new URL(`../${sourceFile(url)}`, import.meta.url)));
  }
});

test("the key file in the site holds the key", () => {
  const file = new URL(`../docs/${INDEXNOW_KEY}.txt`, import.meta.url);
  assert.equal(readFileSync(file, "utf8").trim(), INDEXNOW_KEY);
});

test("only the addresses of changed files are reported, once each", () => {
  const home = `${SITE_ORIGIN}/`;
  const blog = `${SITE_ORIGIN}/blog/`;
  const trust = `${SITE_ORIGIN}/trust.html`;
  const changed = new Set(["docs/index.html", "docs/blog/index.html"]);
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
