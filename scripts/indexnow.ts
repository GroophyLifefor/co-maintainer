/** Tells the IndexNow search engines which pages of the site a push changed.
 *
 *   BEFORE_SHA=<commit> node scripts/indexnow.ts
 *
 * `deploy-site.yml` builds the site into site-dist/ and copies it with rsync.
 * The addresses come from site-dist/sitemap.xml. With `RSYNC_LOG` (the
 * itemized output of that rsync) only the pages the copy changed are sent,
 * without it every address in the sitemap. A page that left the site is not
 * sent: its old address answers with a redirect, not a 404.
 * Nothing is sent until the public site serves what was built. */
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { INDEXNOW_KEY, SITE_ORIGIN } from "./build_docs.ts";

const ENDPOINT = "https://api.indexnow.org/indexnow";
const SITE_DIR = "site-dist/";
const LIVE_ATTEMPTS = 30;
const LIVE_RETRY_MS = 10_000;

export function sitemapUrls(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
}

/** The built file behind a public address, from the repository root. */
export function sourceFile(url: string): string {
  const path = url.slice(`${SITE_ORIGIN}/`.length);
  const isFolder = path === "" || path.endsWith("/");
  return `${SITE_DIR}${path}${isFolder ? "index.html" : ""}`;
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

/** The files an `rsync --itemize-changes` run sent, as paths under site-dist/. */
export function sentFiles(log: string): Set<string> {
  const sent = new Set<string>();
  for (const line of log.split("\n")) {
    const match = line.match(/^>f\S* (.+)$/);
    if (match) sent.add(`${SITE_DIR}${match[1]}`);
  }
  return sent;
}

function urlsToReport(rsyncLog: string): string[] {
  const current = sitemapUrls(readFileSync(`${SITE_DIR}sitemap.xml`, "utf8"));
  if (rsyncLog === "") return current;
  return changedUrls(current, sentFiles(rsyncLog));
}

async function main(): Promise<void> {
  const logFile = process.env.RSYNC_LOG ?? "";
  const urls = urlsToReport(logFile ? readFileSync(logFile, "utf8") : "");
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
