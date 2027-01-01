import { log, startHeartbeat } from "../util/log.ts";
import { interrupted } from "../util/interrupt.ts";
import { graphqlOr } from "./graphql.ts";
import { fileTexts } from "./graphql_files.ts";
import {
  authorOf,
  cacheablePullRequest,
  learnablePullRequest,
} from "./comment_authors.ts";
import {
  countPullRequests,
  DISCUSSION,
  listingPage,
  type ListedDiscussion,
} from "./pr_listing.ts";
import { cacheGet, cacheSet, cacheValues } from "../store/cache_db.ts";
import type { GitHubClient, Json, Options } from "../types.ts";
import { getPull, type GitHubPull } from "./pull.ts";
import type { PullRequest, Source, State } from "../knowledge/types.ts";
import {
  agentInstructionsPattern,
  capInstructionFiles,
  leftOutLine,
  matchInstructionPaths,
  MAX_INSTRUCTION_FILES,
} from "../knowledge/instruction_files.ts";
import { mapWithLimit } from "../util/map_limit.ts";

function decodeBase64(value: string): string {
  const binary = atob(value.replaceAll("\n", ""));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

type FetchPhase = { text: string };

function percent(done: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.round((done / total) * 100)}%`;
}

function changesRequested(reviews: Json[]): boolean {
  return reviews.some((review) => review.state === "CHANGES_REQUESTED");
}

/** The non-empty texts and the GitHub link of each, kept at the same index so
 * a fact can later name a comment and code can find its link. */
export function textsWithLinks(
  items: Json[],
  text: (item: Json) => string,
  max = Infinity,
): { texts: string[]; urls: string[] } {
  const kept = items
    .map((item) => ({ text: text(item), url: String(item.html_url ?? "") }))
    .filter((item) => item.text)
    .slice(0, max);
  return {
    texts: kept.map((item) => item.text),
    urls: kept.map((item) => item.url),
  };
}

/** `textsWithLinks`, with the author of each kept entry at the same index. */
function textsWithAuthors(items: Json[], text: (item: Json) => string) {
  const written = items.filter((item) => text(item));
  return { ...textsWithLinks(written, text), authors: written.map(authorOf) };
}

function reviewCommentText(comment: Json): string {
  const path = String(comment.path ?? "");
  const line = String(comment.line ?? comment.original_line ?? "");
  const body = String(comment.body ?? "");
  return path ? `${path}:${line} ${body}` : body;
}

/** Whether a pull request updated at `updatedAt` falls in the last `months`
 * months. Unset or 0 is every month. The probe counts its window with this
 * too, so the estimate counts what `init` reads. */
export function withinPrWindow(updatedAt: string, months?: number): boolean {
  if (months === undefined || months === 0) return true;
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);
  return new Date(updatedAt) >= cutoff;
}

function listingCovers(cachedMonths: number, current?: number): boolean {
  if (cachedMonths === 0) return true;
  if (current === undefined || current === 0) return false;
  return cachedMonths >= current;
}

function stateKey(states: Options["prState"]): string {
  if (!states || states.length === 0) return "";
  return [...states].sort().join(",");
}

/** `closed` is closed and not merged. GitHub's list has no merged state. */
function matchesPrState(pr: Json, states: Options["prState"]): boolean {
  if (!states || states.length === 0) return true;
  const merged = Boolean(pr.merged_at);
  const state = String(pr.state ?? "");
  return states.some((wanted) => {
    if (wanted === "merged") return merged;
    if (wanted === "open") return state === "open";
    return state === "closed" && !merged;
  });
}

function listQueryState(states: Options["prState"]): "open" | "closed" | "all" {
  if (!states || states.length === 0) return "all";
  const wantsOpen = states.includes("open");
  const wantsClosed = states.includes("closed") || states.includes("merged");
  if (wantsOpen && wantsClosed) return "all";
  if (wantsOpen) return "open";
  return "closed";
}

type CachedListing = {
  maxPrMonths: number;
  /** Empty means every state. Missing on older caches, which listed everything. */
  states?: string;
  items: Json[];
};

async function loadListing(repo: string): Promise<CachedListing | undefined> {
  const raw = await cacheGet("pr-listing", repo);
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as CachedListing;
  if (!Array.isArray(parsed.items)) return undefined;
  return parsed;
}

async function saveListing(
  repo: string,
  maxPrMonths: number | undefined,
  states: Options["prState"],
  items: Json[],
): Promise<void> {
  await cacheSet(
    "pr-listing",
    repo,
    JSON.stringify({
      maxPrMonths: maxPrMonths ?? 0,
      states: stateKey(states),
      // The discussion a GraphQL listing brought is read once, not cached
      // in the listing.
      items: items.map(({ [DISCUSSION]: _discussion, ...item }) => item),
    }),
  );
}

/** The cached listing of the repository, and whether this run can stop at it. */
async function readCachedListing(options: Options) {
  const cached = await loadListing(options.repo);
  const canCatchUp =
    cached !== undefined &&
    listingCovers(cached.maxPrMonths, options.maxPrMonths) &&
    (cached.states ?? "") === stateKey(options.prState);
  const cachedByNumber = new Map(
    (cached?.items ?? []).map((pr) => [Number(pr.number), pr]),
  );
  return { cached, canCatchUp, cachedByNumber };
}

/** Logs what is about to be listed and counts it. The count comes first, so
 * the progress line has a total. Without GraphQL it stays unknown. */
async function startListing(
  client: GitHubClient,
  options: Options,
  concurrency: number,
): Promise<number | undefined> {
  const states = stateKey(options.prState) || "all";
  const window = options.maxPrMonths
    ? `last ${options.maxPrMonths} month${options.maxPrMonths === 1 ? "" : "s"}`
    : "any age";
  log(
    "fetch",
    `pull request listing · states ${states} · window ${window} · concurrency=${concurrency}`,
  );
  return graphqlOr<number | undefined>(
    client,
    "counting pull requests",
    () => countPullRequests(client, options),
    async () => undefined,
  );
}

function fetchedText(selected: Json[], total: number | undefined): string {
  return total === undefined
    ? `fetched ${selected.length}`
    : `fetched ${selected.length.toLocaleString("en-US")} / ${total.toLocaleString("en-US")}`;
}

async function fetchListingPage(
  client: GitHubClient,
  options: Options,
  page: number,
): Promise<Json[]> {
  const pageItems = await client.request<Json[]>(
    `repos/${options.repo}/pulls?state=${listQueryState(options.prState)}&sort=updated&direction=desc&per_page=100&page=${page}`,
  );
  return Array.isArray(pageItems) ? pageItems : [];
}

/** What every page of one listing is read against. */
type ListingRun = {
  options: Options;
  phase: FetchPhase | undefined;
  total: number | undefined;
  canCatchUp: boolean;
  cachedByNumber: Map<number, Json>;
};

/** Keeps the wanted pull requests of one page. True when the listing ends
 * with this page. */
function ingestListingPage(
  run: ListingRun,
  selected: Json[],
  seen: Set<number>,
  page: number,
  pageItems: Json[],
  last = pageItems.length < 100,
): boolean {
  const { options, phase, total, canCatchUp, cachedByNumber } = run;
  if (pageItems.length === 0) {
    const message = `pull request listing · page ${page} · ${fetchedText(selected, total)} · done`;
    if (phase) phase.text = message;
    log("fetch", message);
    return true;
  }
  let stop = false;
  let reason = total === undefined ? "total unknown" : "listing";
  for (const pr of pageItems) {
    const updatedAt = String(pr.updated_at ?? "");
    if (!withinPrWindow(updatedAt, options.maxPrMonths)) {
      stop = true;
      reason = "window reached";
      break;
    }
    if (!matchesPrState(pr, options.prState)) continue;
    const number = Number(pr.number);
    selected.push(pr);
    seen.add(number);
    const prior = cachedByNumber.get(number);
    if (canCatchUp && String(prior?.updated_at ?? "") === updatedAt) {
      stop = true;
      reason = "cache catch-up";
      break;
    }
  }
  const message = `pull request listing · page ${page} · ${fetchedText(selected, total)} · ${reason}`;
  if (phase) phase.text = message;
  log("fetch", message);
  return stop || last;
}

/** GraphQL pages bring each pull request's line counts and discussion, so the
 * per pull request calls are not needed. False when the listing is left to
 * REST: a failure part way drops what was read, to start over. */
async function listWithGraphql(
  client: GitHubClient,
  run: ListingRun,
  selected: Json[],
  seen: Set<number>,
): Promise<boolean> {
  return graphqlOr(
    client,
    "listing pull requests",
    async () => {
      let after: string | undefined;
      for (let page = 1; ; page++) {
        const { items, next } = await listingPage(
          client,
          run.options.repo,
          run.options.prState,
          after,
        );
        const last = next === undefined;
        if (ingestListingPage(run, selected, seen, page, items, last)) {
          return true;
        }
        after = next;
      }
    },
    async () => {
      selected.length = 0;
      seen.clear();
      return false;
    },
  );
}

/** The first REST page alone, then `concurrency` pages at a time, read in
 * order until one ends the listing. */
async function listWithRest(
  client: GitHubClient,
  run: ListingRun,
  selected: Json[],
  seen: Set<number>,
  concurrency: number,
): Promise<void> {
  const fetchPage = (page: number) =>
    fetchListingPage(client, run.options, page);
  let done = ingestListingPage(run, selected, seen, 1, await fetchPage(1));
  let page = 2;
  while (!done) {
    const batch = Array.from(
      { length: concurrency },
      (_, index) => page + index,
    );
    const pages = await mapWithLimit(batch, concurrency, fetchPage);
    for (let index = 0; index < pages.length; index++) {
      if (ingestListingPage(run, selected, seen, batch[index], pages[index])) {
        done = true;
        break;
      }
    }
    page += concurrency;
  }
}

/** After a catch-up stop, the cached pull requests the pages did not bring. */
function addCachedNotSeen(
  options: Options,
  cachedItems: Json[],
  selected: Json[],
  seen: Set<number>,
): void {
  let reused = 0;
  for (const pr of cachedItems) {
    const number = Number(pr.number);
    if (seen.has(number)) continue;
    if (!withinPrWindow(String(pr.updated_at ?? ""), options.maxPrMonths)) {
      continue;
    }
    if (!matchesPrState(pr, options.prState)) continue;
    selected.push(pr);
    seen.add(number);
    reused++;
  }
  if (reused > 0) {
    log(
      "fetch",
      `pull request listing · reused ${reused} cached PRs · ${selected.length} total`,
    );
  }
}

async function listPullRequestPages(
  client: GitHubClient,
  options: Options,
  phase?: FetchPhase,
): Promise<Json[]> {
  const { cached, canCatchUp, cachedByNumber } =
    await readCachedListing(options);
  const selected: Json[] = [];
  const seen = new Set<number>();
  const concurrency = Math.max(1, options.ghConcurrent);
  const total = await startListing(client, options, concurrency);
  const run: ListingRun = {
    options,
    phase,
    total,
    canCatchUp,
    cachedByNumber,
  };
  if (!(await listWithGraphql(client, run, selected, seen))) {
    await listWithRest(client, run, selected, seen, concurrency);
  }
  if (canCatchUp) {
    addCachedNotSeen(options, cached?.items ?? [], selected, seen);
  }
  await saveListing(
    options.repo,
    options.maxPrMonths,
    options.prState,
    selected,
  );
  return selected;
}

async function file(
  client: GitHubClient,
  repo: string,
  path: string,
  branch: string,
): Promise<string | undefined> {
  try {
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const result = await client.request<Json>(
      `repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`,
    );
    if (typeof result.content !== "string") return undefined;
    return decodeBase64(result.content);
  } catch {
    return undefined;
  }
}

/** The files the codebase read fetches: the canonical project files, then
 * up to 20 representative source files, 80 at most. Instruction files read
 * on their own are left out. The probe counts its estimate with this too. */
export function importantCodebasePaths(
  tree: string[],
  isInstruction: Set<string> = new Set(),
): string[] {
  const canonical = tree.filter(
    (path) =>
      !isInstruction.has(path) &&
      /(^|\/)(README|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|CHANGELOG)(\.[^/]*)?$|(^|\/)(package\.json|deno\.json|Cargo\.toml|Makefile|justfile|CODEOWNERS|build\.rs)$|^\.github\/(workflows\/.+\.(yml|yaml)|PULL_REQUEST_TEMPLATE.*)$/i.test(
        path,
      ),
  );
  const representative = tree
    .filter(
      (path) =>
        !isInstruction.has(path) &&
        /\.(rs|ts|tsx|js|jsx|py|go|java|cs|cpp|c|swift)$/i.test(path) &&
        !/(^|\/)(test|tests|vendor|dist|target)\//i.test(path),
    )
    .slice(0, 20);
  return [...new Set([...canonical, ...representative])].slice(0, 80);
}

/** The files of the default branch. GitHub cuts a recursive tree answer off
 * on a large repository and says `truncated`: the rest is then read one
 * subtree at a time. `partial` means some of it could not be read. */
async function repositoryTree(
  client: GitHubClient,
  repo: string,
  branch: string,
  concurrency: number,
): Promise<{ blobs: Json[]; partial: boolean }> {
  const read = (ref: string, recursive: boolean) => {
    const name = encodeURIComponent(ref);
    return client.request<Json>(
      recursive
        ? `repos/${repo}/git/trees/${name}?recursive=1`
        : `repos/${repo}/git/trees/${name}`,
    );
  };
  const entries = (response: Json) =>
    Array.isArray(response.tree) ? (response.tree as Json[]) : [];
  const first = await read(branch, true);
  const blobs = new Map<string, Json>();
  const keep = (items: Json[], prefix: string) => {
    for (const item of items) {
      if (item.type !== "blob") continue;
      const path = `${prefix}${String(item.path)}`;
      blobs.set(path, { ...item, path });
    }
  };
  keep(entries(first), "");
  if (!first.truncated) return { blobs: [...blobs.values()], partial: false };

  log(
    "fetch",
    "the file list is too long for one answer, reading it by directory",
  );
  let partial = false;
  type Subtree = { ref: string; prefix: string; recursive: boolean };
  let pending: Subtree[] = [
    { ref: String(first.sha ?? branch), prefix: "", recursive: false },
  ];
  while (pending.length > 0) {
    const next: Subtree[] = [];
    await mapWithLimit(pending, concurrency, async (subtree) => {
      const { ref, prefix, recursive } = subtree;
      try {
        const response = await read(ref, recursive);
        keep(entries(response), prefix);
        if (recursive) {
          // Cut off again: go down one level.
          if (response.truncated) next.push({ ...subtree, recursive: false });
          return;
        }
        if (response.truncated) partial = true;
        for (const item of entries(response)) {
          if (item.type !== "tree") continue;
          next.push({
            ref: String(item.sha),
            prefix: `${prefix}${String(item.path)}/`,
            recursive: true,
          });
        }
      } catch (error) {
        if (interrupted()) throw error;
        partial = true;
        log(
          "fetch",
          `file list of ${prefix || "the repository root"} unavailable: ${String(error)}`,
        );
      }
    });
    pending = next;
  }
  if (partial) {
    log(
      "fetch",
      `partial result: GitHub truncated the file list and part of it could not be read. Learning from ${blobs.size} files`,
    );
  }
  // GitHub's own order, so the same files are picked as from one full answer.
  const sorted = [...blobs.keys()].sort().map((path) => blobs.get(path)!);
  return { blobs: sorted, partial };
}

/** What the codebase fetch saves while it runs. `instructionFiles` is always
 * named, even when missing: the blob SHAs it is checked against are saved in
 * the same write, so a checkpoint never pairs new SHAs with old contents. */
export type CodebaseCheckpoint = {
  tree: string[];
  treeSha: Record<string, string>;
  files: Record<string, string>;
  instructionFiles: Record<string, string> | undefined;
};

/** What every step of one codebase fetch reads with. */
type CodebaseRun = {
  client: GitHubClient;
  repo: string;
  branch: string;
  concurrency: number;
  previous?: Source;
  phase?: FetchPhase;
};

/** The paths of the default branch and their blob SHAs. */
async function codebaseTree(run: CodebaseRun): Promise<{
  tree: string[];
  treeSha: Record<string, string>;
  partial: boolean;
}> {
  const { blobs, partial } = await repositoryTree(
    run.client,
    run.repo,
    run.branch,
    run.concurrency,
  );
  const tree = blobs.map((item) => String(item.path));
  const treeSha = Object.fromEntries(
    blobs.map((item) => [String(item.path), String(item.sha ?? "")]),
  );
  return { tree, treeSha, partial };
}

/** Instruction files are read first and in full, and only the ones actually
 * read leave the codebase extraction input. A file a cap left out stays
 * there, so a broad pattern never hides a file from both steps. */
async function codebaseInstructions(
  run: CodebaseRun,
  tree: string[],
  treeSha: Record<string, string>,
  pattern: RegExp | null,
): Promise<Record<string, string> | undefined> {
  const paths = pattern ? matchInstructionPaths(tree, pattern) : [];
  if (paths.length === 0) return undefined;
  return await readInstructionFiles(
    run.client,
    run.repo,
    run.branch,
    paths,
    treeSha,
    run.concurrency,
    run.previous,
  );
}

/** Saves what has been read so far, one save after the other. Every
 * checkpoint saves the instruction files with the blob SHAs they were checked
 * against, never old text under new SHAs. */
function codebaseCheckpoint(
  read: CodebaseCheckpoint,
  progress?: (data: CodebaseCheckpoint) => Promise<void>,
): () => Promise<void> {
  let save = Promise.resolve();
  return () => {
    if (!progress) return Promise.resolve();
    save = save.then(() =>
      progress({
        tree: read.tree,
        treeSha: read.treeSha,
        files: { ...read.files },
        instructionFiles: read.instructionFiles && {
          ...read.instructionFiles,
        },
      }),
    );
    return save;
  };
}

/** The text of the previous fetch, when the file's blob SHA has not moved. */
function unchangedText(
  path: string,
  treeSha: Record<string, string>,
  previous?: Source,
): string | undefined {
  const sha = previous?.treeSha?.[path];
  return sha && sha === treeSha[path] ? previous?.files[path] : undefined;
}

/** The files the cache cannot answer, read in GraphQL batches. */
async function batchedCodebaseTexts(
  run: CodebaseRun,
  paths: string[],
  treeSha: Record<string, string>,
): Promise<Map<string, string | undefined>> {
  return await fileTexts(
    run.client,
    run.repo,
    run.branch,
    paths.filter(
      (path) => unchangedText(path, treeSha, run.previous) === undefined,
    ),
  );
}

/** Counts the files done, for the heartbeat text and one log line each. */
function codebaseCounter(
  total: number,
  phase?: FetchPhase,
): (kind: "cache" | "file", path: string) => void {
  let completed = 0;
  return (kind, path) => {
    completed++;
    if (phase) {
      phase.text = `codebase files ${completed}/${total} · ${percent(
        completed,
        total,
      )}`;
    }
    log(
      "fetch",
      `codebase ${kind} ${completed}/${total} · ${percent(
        completed,
        total,
      )}: ${path}`,
    );
  };
}

/** Fills `read.files` from the cache and the GraphQL batches, and reads with
 * REST the ones GraphQL could not give in full. */
async function readCodebaseFiles(
  run: CodebaseRun,
  paths: string[],
  batched: Map<string, string | undefined>,
  read: CodebaseCheckpoint,
  checkpoint: () => Promise<void>,
): Promise<void> {
  const done = codebaseCounter(paths.length, run.phase);
  await mapWithLimit(paths, run.concurrency, async (path) => {
    const cached = unchangedText(path, read.treeSha, run.previous);
    if (cached !== undefined) {
      read.files[path] = cached;
      done("cache", path);
      await checkpoint();
      return;
    }
    const content = batched.has(path)
      ? batched.get(path)
      : await file(run.client, run.repo, path, run.branch);
    if (content !== undefined && content.length <= 200_000) {
      read.files[path] = content;
    }
    done("file", path);
    await checkpoint();
  });
}

async function codebase(
  client: GitHubClient,
  repo: string,
  meta: Json,
  concurrency: number,
  previous?: Source,
  phase?: FetchPhase,
  progress?: (data: CodebaseCheckpoint) => Promise<void>,
  instructionPattern: RegExp | null = null,
): Promise<{
  tree: string[];
  treeSha: Record<string, string>;
  files: Record<string, string>;
  instructionFiles?: Record<string, string>;
  treePartial?: boolean;
}> {
  const branch = String(meta.default_branch ?? "main");
  const run = { client, repo, branch, concurrency, previous, phase };
  const { tree, treeSha, partial } = await codebaseTree(run);
  const instructionFiles = await codebaseInstructions(
    run,
    tree,
    treeSha,
    instructionPattern,
  );
  const isInstruction = new Set(Object.keys(instructionFiles ?? {}));
  const important = importantCodebasePaths(tree, isInstruction);
  const files: Record<string, string> = {};
  if (phase) {
    phase.text = `codebase files 0/${important.length} · 0% · concurrency=${concurrency}`;
  }
  log(
    "fetch",
    `codebase · ${important.length} files · concurrency=${concurrency}`,
  );
  const read = { tree, treeSha, files, instructionFiles };
  const checkpoint = codebaseCheckpoint(read, progress);
  if (instructionFiles) await checkpoint();
  const batched = await batchedCodebaseTexts(run, important, treeSha);
  await readCodebaseFiles(run, important, batched, read, checkpoint);
  // Nothing matched: no log line and no new state field, so a repository
  // without instruction files is fetched exactly as before.
  return {
    tree,
    treeSha,
    files,
    ...(instructionFiles ? { instructionFiles } : {}),
    ...(partial ? { treePartial: true } : {}),
  };
}

/** Reads the matched instruction files in full, reusing a cached copy whose
 * blob SHA has not moved, and applies the count and size caps. Every file left
 * out is named in the build output. */
async function readInstructionFiles(
  client: GitHubClient,
  repo: string,
  branch: string,
  paths: string[],
  treeSha: Record<string, string>,
  concurrency: number,
  previous?: Source,
): Promise<Record<string, string>> {
  const wanted = paths.slice(0, MAX_INSTRUCTION_FILES);
  const overCount = paths.slice(MAX_INSTRUCTION_FILES).map((path) => ({
    path,
    reason: `over the ${MAX_INSTRUCTION_FILES}-file cap`,
  }));
  log("fetch", `instruction files · ${wanted.length} matched`);
  const contents = await mapWithLimit(wanted, concurrency, async (path) => {
    const cached = previous?.instructionFiles?.[path];
    if (
      cached !== undefined &&
      previous?.treeSha?.[path] &&
      previous.treeSha[path] === treeSha[path]
    ) {
      return { path, content: cached };
    }
    return { path, content: await file(client, repo, path, branch) };
  });
  const selection = capInstructionFiles(contents);
  const leftOut = [...selection.leftOut, ...overCount];
  if (leftOut.length > 0) log("fetch", leftOutLine(leftOut));
  return selection.files;
}

/** One pull request's cached evidence, keyed by number. `cacheValues` returns
 * the newest rows first, so a later row for the same number wins. Legacy
 * entries still in the state blob are merged in when their row is missing, so
 * a migration interrupted after the first row resumes instead of treating the
 * rows it wrote as proof that every pull request moved. */
async function loadPrCache(
  repo: string,
  previous: State | undefined,
): Promise<Map<number, PullRequest>> {
  const cache = new Map<number, PullRequest>();
  for (const raw of await cacheValues("pr", `${repo}:`)) {
    try {
      const pr = JSON.parse(raw) as PullRequest;
      if (typeof pr?.number === "number") cache.set(pr.number, pr);
    } catch {
      // A corrupt row is skipped rather than losing every other row.
    }
  }
  for (const pr of legacyPrCache(previous)) {
    if (cache.has(pr.number)) continue;
    cache.set(pr.number, pr);
    await savePr(repo, pr);
  }
  return cache;
}

/** The single state blob used to hold every decided pull request before they
 * moved to one row per pull request. Read once, then rewritten as rows. */
function legacyPrCache(previous: State | undefined): PullRequest[] {
  const source = previous?.source as
    | (Source & { pullRequestCache?: PullRequest[] })
    | undefined;
  const byNumber = new Map<number, PullRequest>();
  for (const pr of [
    ...(source?.pullRequestCache ?? []),
    ...(source?.pullRequests ?? []),
  ]) {
    if (!byNumber.has(pr.number)) byNumber.set(pr.number, pr);
  }
  return [...byNumber.values()];
}

async function savePr(repo: string, pr: PullRequest): Promise<void> {
  await cacheSet("pr", `${repo}:${pr.number}`, JSON.stringify(pr));
}

/** The listed pull requests without the `--exclude-pr` numbers. Applied after
 * the listing is saved, so the cached listing stays whole and a later build
 * without the option reads the same pull requests as before. */
export function excludePullRequests(
  listed: Json[],
  excluded: number[] | undefined,
): Json[] {
  if (!excluded || excluded.length === 0) return listed;
  const left = new Set(excluded);
  const kept = listed.filter((pr) => !left.has(Number(pr.number)));
  log(
    "fetch",
    `--exclude-pr · left out ${listed.length - kept.length} listed of ${left.size} named`,
  );
  return kept;
}

type PullStats = Pick<GitHubPull, "additions" | "deletions">;

/** What the per-pull-request step reads from, and the counters the pulls in
 * flight share. */
type PullStep = {
  client: GitHubClient;
  options: Options;
  cache: Map<number, PullRequest>;
  botLogin: string | undefined;
  total: number;
  counts: { completed: number; leftOut: number };
  phase: FetchPhase | undefined;
};

/** The line counts from the listing or an up-to-date cached row, else from the
 * pull request itself. Unset when that read fails. */
async function readPullStats(
  client: GitHubClient,
  repo: string,
  pr: Json,
  cached: PullRequest | undefined,
): Promise<PullStats | undefined> {
  const number = Number(pr.number);
  const listedAdditions = Number(pr.additions);
  const listedDeletions = Number(pr.deletions);
  const listedStatsAvailable =
    Number.isFinite(listedAdditions) &&
    Number.isFinite(listedDeletions) &&
    pr.additions !== undefined &&
    pr.deletions !== undefined;
  if (listedStatsAvailable) {
    return { additions: listedAdditions, deletions: listedDeletions };
  }
  const cachedStatsAvailable =
    cached &&
    cached.updatedAt === String(pr.updated_at ?? "") &&
    cached.headSha === String((pr.head as Json | undefined)?.sha ?? "") &&
    Number.isFinite(cached.additions) &&
    Number.isFinite(cached.deletions);
  if (cachedStatsAvailable) {
    return { additions: cached.additions, deletions: cached.deletions };
  }
  try {
    return await getPull(client, repo, number);
  } catch (error) {
    log(
      "fetch",
      `PR #${number} detail unavailable. Diff skipped: ${String(error)}`,
    );
    return undefined;
  }
}

/** The pull request as it is now: the listing's fields, with the discussion and
 * diff of the cached row until they are read again. */
function currentPullRequest(
  pr: Json,
  cached: PullRequest | undefined,
  stats: PullStats | undefined,
): PullRequest {
  const current: PullRequest = {
    number: Number(pr.number),
    title: String(pr.title ?? ""),
    body: String(pr.body ?? ""),
    state: String(pr.state ?? ""),
    merged: Boolean(pr.merged_at),
    ...(pr.merged_at ? { mergedAt: String(pr.merged_at) } : {}),
    updatedAt: String(pr.updated_at ?? ""),
    headSha: String((pr.head as Json | undefined)?.sha ?? ""),
    labels: Array.isArray(pr.labels)
      ? pr.labels.map((label) => String((label as Json).name))
      : [],
    additions: Number(stats?.additions ?? cached?.additions ?? 0),
    deletions: Number(stats?.deletions ?? cached?.deletions ?? 0),
    comments: cached?.comments ?? [],
    reviewComments: cached?.reviewComments ?? [],
    reviews: cached?.reviews ?? [],
    ...(cached?.commentUrls ? { commentUrls: cached.commentUrls } : {}),
    ...(cached?.reviewCommentUrls
      ? { reviewCommentUrls: cached.reviewCommentUrls }
      : {}),
    ...(cached?.reviewUrls ? { reviewUrls: cached.reviewUrls } : {}),
    ...(cached?.commentAuthors
      ? { commentAuthors: cached.commentAuthors }
      : {}),
    ...(cached?.reviewCommentAuthors
      ? { reviewCommentAuthors: cached.reviewCommentAuthors }
      : {}),
    ...(cached?.reviewAuthors ? { reviewAuthors: cached.reviewAuthors } : {}),
    changedFiles: cached?.changedFiles ?? [],
    diff: cached?.diff ?? "",
  };
  if (typeof cached?.changesRequested === "boolean") {
    current.changesRequested = cached.changesRequested;
  }
  return current;
}

/** What changed since the cached row, and whether that row alone already drops
 * the pull request. */
function pullRequestChanges(
  options: Options,
  current: PullRequest,
  cached: PullRequest | undefined,
) {
  // A row cached before comment links were kept is read again once, after
  // the repository turned references on, so its rules get links.
  const missingLinks =
    options.refreshCommentLinks === true &&
    cached !== undefined &&
    cached.commentUrls === undefined &&
    cached.reviewCommentUrls === undefined &&
    cached.reviewUrls === undefined;
  // So is a row cached before comment authors were kept: without them
  // nothing it holds can be learned from.
  const missingAuthors =
    cached !== undefined &&
    (cached.commentAuthors === undefined ||
      cached.reviewCommentAuthors === undefined ||
      cached.reviewAuthors === undefined);
  return {
    discussionUnchanged:
      cached?.updatedAt === current.updatedAt &&
      !missingLinks &&
      !missingAuthors,
    decisionKnown: typeof cached?.changesRequested === "boolean",
    diffUnchanged: cached?.headSha === current.headSha && Boolean(cached?.diff),
    droppedFromCache: Boolean(
      options.onlyRequestChangedPr &&
      cached?.updatedAt === current.updatedAt &&
      cached.changesRequested === false,
    ),
  };
}

type PullChanges = ReturnType<typeof pullRequestChanges>;

async function loadComments(
  client: GitHubClient,
  repo: string,
  listed: ListedDiscussion,
  current: PullRequest,
): Promise<void> {
  const comments =
    listed.comments ??
    (await client.pages<Json>(
      `repos/${repo}/issues/${current.number}/comments`,
    ));
  const kept = textsWithAuthors(comments, (comment) =>
    String(comment.body ?? ""),
  );
  current.comments = kept.texts;
  current.commentUrls = kept.urls;
  current.commentAuthors = kept.authors;
}

/** Inline review comments carry most of the substantive feedback, and the
 * reviewer only sees them if they are read here. */
async function loadReviewComments(
  client: GitHubClient,
  repo: string,
  listed: ListedDiscussion,
  current: PullRequest,
): Promise<void> {
  const comments =
    listed.reviewComments ??
    (await client.pages<Json>(
      `repos/${repo}/pulls/${current.number}/comments`,
    ));
  const kept = textsWithAuthors(comments, reviewCommentText);
  current.reviewComments = kept.texts;
  current.reviewCommentUrls = kept.urls;
  current.reviewCommentAuthors = kept.authors;
}

async function loadReviews(
  client: GitHubClient,
  repo: string,
  listed: ListedDiscussion,
  current: PullRequest,
): Promise<void> {
  const reviews =
    listed.reviews ??
    (await client.pages<Json>(`repos/${repo}/pulls/${current.number}/reviews`));
  const kept = textsWithAuthors(reviews, (review) => String(review.body ?? ""));
  current.reviews = kept.texts;
  current.reviewUrls = kept.urls;
  current.reviewAuthors = kept.authors;
  current.changesRequested = changesRequested(reviews);
}

/** `--only-request-changed-pr`: the reviews are read first, and the rest only
 * when they keep the pull request. Returns whether it is dropped. */
async function loadRequestChangedDiscussion(
  client: GitHubClient,
  repo: string,
  listed: ListedDiscussion,
  current: PullRequest,
  discussionUnchanged: boolean,
): Promise<boolean> {
  await loadReviews(client, repo, listed, current);
  if (!current.changesRequested) return true;
  if (!discussionUnchanged) {
    await loadComments(client, repo, listed, current);
    await loadReviewComments(client, repo, listed, current);
  }
  return false;
}

/** Reads the parts of the discussion the cache cannot answer for. Returns
 * whether the pull request is dropped. */
async function loadDiscussion(
  client: GitHubClient,
  options: Options,
  listed: ListedDiscussion,
  current: PullRequest,
  changes: PullChanges,
): Promise<boolean> {
  const { discussionUnchanged, decisionKnown } = changes;
  if (changes.droppedFromCache) return true;
  if (
    options.onlyRequestChangedPr &&
    (!discussionUnchanged || !decisionKnown)
  ) {
    return loadRequestChangedDiscussion(
      client,
      options.repo,
      listed,
      current,
      discussionUnchanged,
    );
  }
  if (!discussionUnchanged) {
    await loadComments(client, options.repo, listed, current);
    await loadReviewComments(client, options.repo, listed, current);
    await loadReviews(client, options.repo, listed, current);
  }
  return false;
}

function discussionStatusText(dropped: boolean, changes: PullChanges): string {
  if (dropped) {
    return changes.droppedFromCache ? "dropped cache" : "dropped download";
  }
  return changes.discussionUnchanged
    ? "comments/reviews cache"
    : "download comments/reviews";
}

function diffTooLarge(options: Options, current: PullRequest): boolean {
  return (
    options.maxPullRequestChangeLines !== undefined &&
    current.additions + current.deletions > options.maxPullRequestChangeLines
  );
}

function diffStatusText(
  options: Options,
  current: PullRequest,
  dropped: boolean,
  diffUnchanged: boolean,
  statsKnown: boolean,
): string {
  if (dropped || !options.includePullRequestChanges) return "diff disabled";
  if (diffUnchanged) return "diff cache";
  if (!statsKnown) return "diff unavailable";
  if (diffTooLarge(options, current)) {
    const lines = current.additions + current.deletions;
    return `diff skipped (${lines} lines > limit)`;
  }
  return "download diff";
}

async function readDiff(
  client: GitHubClient,
  options: Options,
  current: PullRequest,
): Promise<void> {
  if (diffTooLarge(options, current)) {
    current.changedFiles = [];
    current.diff = "";
    return;
  }
  // A diff GitHub still cannot serve after its retries leaves this pull
  // request without a diff instead of stopping the run. Nothing is
  // cached for it, so the next run asks again.
  let files: Json[] = [];
  try {
    files = await client.pages<Json>(
      `repos/${options.repo}/pulls/${current.number}/files`,
    );
  } catch (error) {
    if (interrupted()) throw error;
    log(
      "fetch",
      `PR #${current.number} diff unavailable, kept without it: ${String(error)}`,
    );
  }
  current.changedFiles = files
    .map((item) => String(item.filename))
    .filter(Boolean);
  current.diff = files
    .map((item) => {
      const path = String(item.filename ?? "");
      const patch = String(item.patch ?? "");
      return patch ? `FILE: ${path}\n${patch}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

async function savePullRequestIfChanged(
  options: Options,
  current: PullRequest,
  cached: PullRequest | undefined,
  changes: PullChanges,
  botLogin: string | undefined,
): Promise<void> {
  const shouldSave =
    !cached ||
    !changes.discussionUnchanged ||
    !changes.diffUnchanged ||
    (!changes.decisionKnown && typeof current.changesRequested === "boolean");
  if (!shouldSave) return;
  await savePr(
    options.repo,
    cacheablePullRequest(current, botLogin, options.maxComments),
  );
}

/** The progress text while a pull request's diff is being read. */
function noteStarted(step: PullStep, number: number, status: string): void {
  if (!step.phase) return;
  const { completed } = step.counts;
  step.phase.text = `PR #${number} · ${status} · ${completed}/${step.total} · ${percent(
    completed,
    step.total,
  )}`;
}

function noteFinished(step: PullStep, number: number, status: string): void {
  const completed = ++step.counts.completed;
  const done = percent(completed, step.total);
  if (step.phase) {
    step.phase.text = `pull requests ${completed}/${step.total} · ${done}`;
  }
  log(
    "fetch",
    `PR ${completed}/${step.total} · ${done} #${number} · ${status}`,
  );
}

/** One listed pull request, read as far as the cache requires. Returns what the
 * guide may learn from it, or nothing when it is dropped. */
async function collectPullRequest(
  step: PullStep,
  pr: Json,
): Promise<PullRequest | undefined> {
  const { client, options, botLogin } = step;
  const cached = step.cache.get(Number(pr.number));
  const stats = await readPullStats(client, options.repo, pr, cached);
  const current = currentPullRequest(pr, cached, stats);
  const changes = pullRequestChanges(options, current, cached);
  // A GraphQL listing brought the discussion along. A part it could not
  // fit is read with REST.
  const listed = (pr[DISCUSSION] ?? {}) as ListedDiscussion;
  const dropped = await loadDiscussion(
    client,
    options,
    listed,
    current,
    changes,
  );
  const status = `${discussionStatusText(dropped, changes)} · ${diffStatusText(
    options,
    current,
    dropped,
    changes.diffUnchanged,
    Boolean(stats),
  )}`;
  noteStarted(step, current.number, status);
  if (
    !dropped &&
    options.includePullRequestChanges &&
    !changes.diffUnchanged &&
    stats
  ) {
    await readDiff(client, options, current);
  }
  await savePullRequestIfChanged(options, current, cached, changes, botLogin);
  let learned: PullRequest | undefined;
  if (!dropped) {
    const learnable = learnablePullRequest(
      current,
      botLogin,
      options.maxComments,
    );
    learned = learnable.pr;
    step.counts.leftOut += learnable.leftOut;
  }
  noteFinished(step, current.number, status);
  return learned;
}

function logPullRequestSummary(
  options: Options,
  listed: number,
  kept: number,
  leftOut: number,
): void {
  if (leftOut > 0) {
    log(
      "fetch",
      `${leftOut} comment${leftOut === 1 ? "" : "s"} left out of rule learning: not by an owner, member or collaborator, or by the App's own bot`,
    );
  }
  if (options.onlyRequestChangedPr) {
    log(
      "fetch",
      `only request-changed pr · kept ${kept} · dropped ${listed - kept}`,
    );
  }
}

async function pullRequests(
  client: GitHubClient,
  options: Options,
  previous: State | undefined,
  phase?: FetchPhase,
): Promise<PullRequest[]> {
  if (phase) phase.text = "listing pull requests · page 0 · fetched 0";
  const selected = excludePullRequests(
    await listPullRequestPages(client, options, phase),
    options.excludePrs,
  );
  const cache = await loadPrCache(options.repo, previous);
  // Only an App client has a bot of its own.
  const botLogin = selected.length ? await client.botLogin?.() : undefined;
  if (phase) {
    phase.text = `pull requests 0/${selected.length} · 0% · concurrency=${options.ghConcurrent}`;
  }
  log(
    "fetch",
    `${selected.length} pull requests · concurrency=${options.ghConcurrent}`,
  );
  const step: PullStep = {
    client,
    options,
    cache,
    botLogin,
    total: selected.length,
    counts: { completed: 0, leftOut: 0 },
    phase,
  };
  const result = await mapWithLimit(selected, options.ghConcurrent, (pr) =>
    collectPullRequest(step, pr),
  );
  const kept = result.filter((item): item is PullRequest => !!item);
  logPullRequestSummary(
    options,
    selected.length,
    kept.length,
    step.counts.leftOut,
  );
  return kept;
}

function commitLimit(maxCommits: number | undefined): number | undefined {
  return maxCommits && maxCommits > 0 ? maxCommits : undefined;
}

function commitsCovered(
  cached: Json[],
  previousMax: number | undefined,
  limit: number | undefined,
): boolean {
  if (cached.length === 0) return false;
  const previousAll = commitLimit(previousMax) === undefined;
  if (limit === undefined) return previousAll;
  return previousAll || cached.length >= limit;
}

async function commits(
  client: GitHubClient,
  options: Options,
  meta: Json,
  previous: State | undefined,
  phase?: FetchPhase,
): Promise<Json[]> {
  const branch = String(meta.default_branch ?? "main");
  const limit = commitLimit(options.maxCommits);
  const cached = previous?.source.commits ?? [];
  const cachedTip = String(cached[0]?.sha ?? "");
  const endpoint = `repos/${options.repo}/commits?sha=${encodeURIComponent(branch)}`;
  const note = (page: number, fetched: number) => {
    const message = `commit history · page ${page} · fetched ${fetched} · total unknown`;
    if (phase) phase.text = message;
    log("fetch", message);
  };
  if (phase) phase.text = "commit history · page 0 · fetched 0";
  if (!cachedTip) {
    return client.pages<Json>(endpoint, limit, note);
  }

  const fresh: Json[] = [];
  let found = false;
  for (let page = 1; ; page++) {
    const pageItems = await client.request<Json[]>(
      `${endpoint}&per_page=100&page=${page}`,
    );
    const items = Array.isArray(pageItems) ? pageItems : [];
    for (const commit of items) {
      if (String(commit.sha ?? "") === cachedTip) {
        found = true;
        break;
      }
      fresh.push(commit);
      if (limit !== undefined && fresh.length >= limit) break;
    }
    note(page, fresh.length);
    if (
      found ||
      items.length < 100 ||
      (limit !== undefined && fresh.length >= limit)
    ) {
      break;
    }
  }

  if (!found || !commitsCovered(cached, previous?.options.maxCommits, limit)) {
    if (found) return client.pages<Json>(endpoint, limit, note);
    return limit === undefined ? fresh : fresh.slice(0, limit);
  }

  const selected = [...fresh];
  for (const commit of cached) {
    if (limit !== undefined && selected.length >= limit) break;
    selected.push(commit);
  }
  const reused = selected.length - fresh.length;
  if (reused > 0) {
    log(
      "fetch",
      `commit history · reused ${reused} cached commits · ${selected.length} total`,
    );
  }
  return selected;
}

export async function collectSource(
  client: GitHubClient,
  options: Options,
  previous?: State,
  codebaseProgress?: (data: CodebaseCheckpoint) => Promise<void>,
): Promise<Source> {
  const phase: FetchPhase = { text: "reading repository metadata" };
  const stopHeartbeat = startHeartbeat(() => phase.text);
  try {
    const repo = await client.request<Json>(`repos/${options.repo}`);
    const includeCodebase =
      options.includeCodebase || options.includeHowRepoWorks;
    // Instruction files belong to `--include-codebase` alone: with it off
    // there is no `INSTRUCTIONS.md`.
    const instructionPattern = options.includeCodebase
      ? agentInstructionsPattern(options.agentInstructions)
      : null;
    const files: {
      tree: string[];
      treeSha: Record<string, string>;
      files: Record<string, string>;
      instructionFiles?: Record<string, string>;
      treePartial?: boolean;
    } = includeCodebase
      ? await codebase(
          client,
          options.repo,
          repo,
          options.ghConcurrent,
          previous?.source,
          phase,
          codebaseProgress,
          instructionPattern,
        )
      : { tree: [], treeSha: {}, files: {} };
    const selectedPullRequests = options.includePullRequests
      ? await pullRequests(client, options, previous, phase)
      : [];
    const commitData = options.includeCommitHistory
      ? await commits(client, options, repo, previous, phase)
      : [];
    return {
      repo,
      tree: files.tree,
      treeSha: files.treeSha,
      files: files.files,
      ...(files.instructionFiles
        ? { instructionFiles: files.instructionFiles }
        : {}),
      ...(files.treePartial ? { treePartial: true } : {}),
      pullRequests: selectedPullRequests,
      commits: commitData,
    };
  } finally {
    stopHeartbeat();
  }
}
