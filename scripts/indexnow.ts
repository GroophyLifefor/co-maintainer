/** Tells the IndexNow search engines which pages of the site a push changed.
 *
 *   BEFORE_SHA=<commit> node scripts/indexnow.ts
 *
 * `deploy-site.yml` runs this after the site is copied. The addresses come
 * from `docs/sitemap.xml`, before and after the push, so a removed page is
 * reported too. Without `BEFORE_SHA` every address in the sitemap is sent.
 * Nothing is sent until the public site serves what was committed. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { INDEXNOW_KEY, SITE_ORIGIN } from "./build_docs.ts";

const ENDPOINT = "https://api.indexnow.org/indexnow";
const DOCS_DIR = "docs/";
const LIVE_ATTEMPTS = 30;
const LIVE_RETRY_MS = 10_000;
const NO_COMMIT = /^0*$/;

export function sitemapUrls(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
}

/** The committed file behind a public address, from the repository root. */
export function sourceFile(url: string): string {
  const path = url.slice(`${SITE_ORIGIN}/`.length);
  const isFolder = path === "" || path.endsWith("/");
  return `${DOCS_DIR}${path}${isFolder ? "index.html" : ""}`;
}

export function changedUrls(
  urls: readonly string[],
  changedFiles: ReadonlySet<string>,
): string[] {
  return [...new Set(urls)].filter((url) => changedFiles.has(sourceFile(url)));
}

/** `expected` is undefined for a removed page, which must stop answering. */
export async function waitUntilLive(
  url: string,
  expected: string | undefined,
  fetcher: typeof fetch = fetch,
  retryMs = LIVE_RETRY_MS,
): Promise<void> {
  for (let attempt = 1; attempt <= LIVE_ATTEMPTS; attempt++) {
    const response = await fetcher(url, { cache: "no-store" });
    const isLive =
      expected === undefined
        ? response.status === 404
        : response.ok && (await response.text()) === expected;
    if (isLive) return;
    await sleep(retryMs);
  }
  throw new Error(`${url} does not serve the pushed version yet`);
}

export async function submit(
  urls: readonly string[],
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const response = await fetcher(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      host: new URL(SITE_ORIGIN).host,
      key: INDEXNOW_KEY,
      keyLocation: `${SITE_ORIGIN}/${INDEXNOW_KEY}.txt`,
      urlList: urls,
    }),
  });
  if (response.status !== 200 && response.status !== 202) {
    const answer = await response.text();
    throw new Error(`IndexNow answered ${response.status}: ${answer}`);
  }
  return response.status;
}

function git(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
  return result.stdout;
}

function urlsToReport(before: string): string[] {
  const sitemap = `${DOCS_DIR}sitemap.xml`;
  const current = sitemapUrls(readFileSync(sitemap, "utf8"));
  if (NO_COMMIT.test(before)) return current;
  const previous = sitemapUrls(git(["show", `${before}:${sitemap}`]));
  const diff = git(["diff", "--name-only", before, "HEAD", "--", DOCS_DIR]);
  return changedUrls([...current, ...previous], new Set(diff.split("\n")));
}

async function main(): Promise<void> {
  const urls = urlsToReport(process.env.BEFORE_SHA ?? "");
  if (urls.length === 0) {
    console.log("IndexNow: no page changed, nothing sent");
    return;
  }
  for (const url of urls) {
    const file = sourceFile(url);
    const expected = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    await waitUntilLive(url, expected);
  }
  const status = await submit(urls);
  console.log(`IndexNow answered ${status} for ${urls.length} URLs`);
  for (const url of urls) console.log(`  ${url}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
