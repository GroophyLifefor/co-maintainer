import { deepStrictEqual, rejects } from "node:assert";
import { test } from "node:test";
import { collectSource } from "./collect.ts";
import { cacheGet, cacheSet } from "../store/cache_db.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { armInterrupt, disarmInterrupt } from "../util/interrupt.ts";
import { withLogSink } from "../util/log.ts";
import type { GitHubClient, Json, Options } from "../types.ts";

// The cache directory of this file's own, never the developer's real one.
isolateTestFile();

type Listed = {
  number: number;
  updated: string;
  head: string;
  lines?: number;
  changesRequested?: boolean;
  detailFails?: boolean;
  filesFail?: boolean;
  commentsFail?: boolean;
};

function listed(pr: Listed): Json {
  return {
    number: pr.number,
    title: `T${pr.number}`,
    updated_at: pr.updated,
    head: { sha: pr.head },
    ...(pr.lines === undefined ? {} : { additions: pr.lines, deletions: 0 }),
  };
}

function entry(body: string, association = "MEMBER"): Json {
  return { body, user: { login: "dev" }, author_association: association };
}

/** Records every request, log line and progress text in the order they happen.
 * Each request ticks the heartbeat, so the progress text of that moment is
 * printed. */
function recorder(
  events: string[],
  pulls: Listed[],
  tick: () => void,
): GitHubClient {
  const seen = (kind: string, endpoint: string) => {
    tick();
    events.push(`${kind} ${endpoint.replace(/^repos\/fixture\/[a-z]+\//, "")}`);
  };
  const pull = (endpoint: string) =>
    pulls.find((pr) =>
      new RegExp(`/(pulls|issues)/${pr.number}(/|$)`).test(endpoint),
    )!;
  return {
    async botLogin() {
      return "cm[bot]";
    },
    async request<T>(endpoint: string): Promise<T> {
      seen("request", endpoint);
      if (/^repos\/fixture\/[a-z]+$/.test(endpoint)) {
        return { default_branch: "main" } as T;
      }
      if (endpoint.includes("/pulls?")) return pulls.map(listed) as T;
      if (pull(endpoint).detailFails) throw new Error("no detail");
      return { additions: 2, deletions: 1 } as T;
    },
    async pages<T>(endpoint: string): Promise<T[]> {
      seen("pages", endpoint);
      const pr = pull(endpoint);
      if (endpoint.endsWith("/files")) {
        if (pr.filesFail) throw new Error("no files");
        return [{ filename: "a.ts", patch: `@@ ${pr.head}` }] as T[];
      }
      if (endpoint.endsWith("/reviews")) {
        const state = pr.changesRequested ? "CHANGES_REQUESTED" : "APPROVED";
        return [{ ...entry("review"), state }] as T[];
      }
      if (endpoint.includes("/issues/")) {
        if (pr.commentsFail) throw new Error("no comments");
        return [entry("comment"), entry("outsider", "NONE")] as T[];
      }
      return [{ ...entry("inline"), path: "a.ts", line: 1 }] as T[];
    },
  };
}

test("each pull request is read, cached and reported as before", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const events: string[] = [];
  const run = async (
    name: string,
    pulls: Listed[],
    overrides: Partial<Options> = {},
  ) => {
    const repo = `fixture/${name}`;
    events.push(`== ${name}`);
    const source = await withLogSink(
      (phase, message) =>
        events.push(`${phase} ${message.replace(/ · \d+s elapsed$/, "")}`),
      () =>
        collectSource(
          recorder(events, pulls, () => t.mock.timers.tick(15_000)),
          testOptions({
            repo,
            includeCodebase: false,
            includePullRequests: true,
            includePullRequestChanges: true,
            maxPullRequestChangeLines: 10,
            ...overrides,
          }),
        ),
    );
    for (const pr of source.pullRequests) {
      events.push(`result ${JSON.stringify(pr)}`);
    }
    for (const pr of pulls) {
      events.push(`cache ${await cacheGet("pr", `${repo}:${pr.number}`)}`);
    }
  };

  const first: Listed[] = [
    { number: 1, updated: "1", head: "h1", lines: 1 },
    { number: 2, updated: "1", head: "h2" },
    { number: 3, updated: "1", head: "h3", detailFails: true },
    { number: 4, updated: "1", head: "h4", lines: 99 },
    { number: 5, updated: "1", head: "h5", lines: 1, filesFail: true },
  ];
  await run("all", first);
  // 1 unchanged, 2 new discussion only, 3 and 5 asked again, 4 a new head.
  await run("all", [
    { number: 2, updated: "2", head: "h2" },
    { number: 4, updated: "2", head: "h4b", lines: 2 },
    first[0]!,
    first[2]!,
    first[4]!,
  ]);

  const only: Listed[] = [
    { number: 1, updated: "1", head: "h1", lines: 1, changesRequested: true },
    { number: 2, updated: "1", head: "h2", lines: 1 },
  ];
  await run("only", only, { onlyRequestChangedPr: true });
  await run("only", only, { onlyRequestChangedPr: true });
  // A row that never stored the review state: only the reviews are read.
  const row = JSON.parse((await cacheGet("pr", "fixture/only:1"))!) as Json;
  delete row.changesRequested;
  await cacheSet("pr", "fixture/only:1", JSON.stringify(row));
  await run("only", only, { onlyRequestChangedPr: true });

  await run("nodiff", [first[0]!], { includePullRequestChanges: false });

  deepStrictEqual(events, EXPECTED);

  // Ctrl-C during the diff read stops the run.
  armInterrupt().abort();
  try {
    await rejects(run("stopped", [first[4]!]), /no files/);
  } finally {
    disarmInterrupt();
  }
});

test("a failed discussion read stops the run and caches nothing", async () => {
  const events: string[] = [];
  const repo = "fixture/broken";
  const pulls = [
    { number: 1, updated: "1", head: "h1", lines: 1, commentsFail: true },
  ];
  await rejects(
    withLogSink(
      () => {},
      () =>
        collectSource(
          recorder(events, pulls, () => {}),
          testOptions({
            repo,
            includeCodebase: false,
            includePullRequests: true,
            includePullRequestChanges: true,
          }),
        ),
    ),
    /^Error: no comments$/,
  );
  deepStrictEqual(events, [
    "request repos/fixture/broken",
    "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
    "pages issues/1/comments",
  ]);
  deepStrictEqual(await cacheGet("pr", `${repo}:1`), undefined);
});

// Recorded from the code before the per-pull-request step was split.
const EXPECTED: string[] = [
  "== all",
  "progress still running reading repository metadata",
  "request repos/fixture/all",
  "fetch pull request listing · states all · window any age · concurrency=1",
  "progress still running listing pull requests · page 0 · fetched 0",
  "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
  "fetch pull request listing · page 1 · fetched 5 · total unknown",
  "fetch 5 pull requests · concurrency=1",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "pages issues/1/comments",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "pages pulls/1/comments",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "pages pulls/1/reviews",
  "progress still running PR #1 · download comments/reviews · download diff · 0/5 · 0%",
  "pages pulls/1/files",
  "fetch PR 1/5 · 20% #1 · download comments/reviews · download diff",
  "progress still running pull requests 1/5 · 20%",
  "request pulls/2",
  "progress still running pull requests 1/5 · 20%",
  "pages issues/2/comments",
  "progress still running pull requests 1/5 · 20%",
  "pages pulls/2/comments",
  "progress still running pull requests 1/5 · 20%",
  "pages pulls/2/reviews",
  "progress still running PR #2 · download comments/reviews · download diff · 1/5 · 20%",
  "pages pulls/2/files",
  "fetch PR 2/5 · 40% #2 · download comments/reviews · download diff",
  "progress still running pull requests 2/5 · 40%",
  "request pulls/3",
  "fetch PR #3 detail unavailable. Diff skipped: Error: no detail",
  "progress still running pull requests 2/5 · 40%",
  "pages issues/3/comments",
  "progress still running pull requests 2/5 · 40%",
  "pages pulls/3/comments",
  "progress still running pull requests 2/5 · 40%",
  "pages pulls/3/reviews",
  "fetch PR 3/5 · 60% #3 · download comments/reviews · diff unavailable",
  "progress still running pull requests 3/5 · 60%",
  "pages issues/4/comments",
  "progress still running pull requests 3/5 · 60%",
  "pages pulls/4/comments",
  "progress still running pull requests 3/5 · 60%",
  "pages pulls/4/reviews",
  "fetch PR 4/5 · 80% #4 · download comments/reviews · diff skipped (99 lines > limit)",
  "progress still running pull requests 4/5 · 80%",
  "pages issues/5/comments",
  "progress still running pull requests 4/5 · 80%",
  "pages pulls/5/comments",
  "progress still running pull requests 4/5 · 80%",
  "pages pulls/5/reviews",
  "progress still running PR #5 · download comments/reviews · download diff · 4/5 · 80%",
  "pages pulls/5/files",
  "fetch PR #5 diff unavailable, kept without it: Error: no files",
  "fetch PR 5/5 · 100% #5 · download comments/reviews · download diff",
  "fetch 5 comments left out of rule learning: not by an owner, member or collaborator, or by the App's own bot",
  'result {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'result {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h2","labels":[],"additions":2,"deletions":1,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h2","commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'result {"number":3,"title":"T3","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h3","labels":[],"additions":0,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'result {"number":4,"title":"T4","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h4","labels":[],"additions":99,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'result {"number":5,"title":"T5","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h5","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h2","labels":[],"additions":2,"deletions":1,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h2","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":3,"title":"T3","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h3","labels":[],"additions":0,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":4,"title":"T4","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h4","labels":[],"additions":99,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":5,"title":"T5","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h5","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  "== all",
  "progress still running reading repository metadata",
  "request repos/fixture/all",
  "fetch pull request listing · states all · window any age · concurrency=1",
  "progress still running listing pull requests · page 0 · fetched 0",
  "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
  "fetch pull request listing · page 1 · fetched 3 · cache catch-up",
  "fetch pull request listing · reused 2 cached PRs · 5 total",
  "fetch 5 pull requests · concurrency=1",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "request pulls/2",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "pages issues/2/comments",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "pages pulls/2/comments",
  "progress still running pull requests 0/5 · 0% · concurrency=1",
  "pages pulls/2/reviews",
  "fetch PR 1/5 · 20% #2 · download comments/reviews · diff cache",
  "progress still running pull requests 1/5 · 20%",
  "pages issues/4/comments",
  "progress still running pull requests 1/5 · 20%",
  "pages pulls/4/comments",
  "progress still running pull requests 1/5 · 20%",
  "pages pulls/4/reviews",
  "progress still running PR #4 · download comments/reviews · download diff · 1/5 · 20%",
  "pages pulls/4/files",
  "fetch PR 2/5 · 40% #4 · download comments/reviews · download diff",
  "fetch PR 3/5 · 60% #1 · comments/reviews cache · diff cache",
  "progress still running PR #3 · comments/reviews cache · download diff · 3/5 · 60%",
  "pages pulls/3/files",
  "fetch PR 4/5 · 80% #3 · comments/reviews cache · download diff",
  "progress still running PR #5 · comments/reviews cache · download diff · 4/5 · 80%",
  "pages pulls/5/files",
  "fetch PR #5 diff unavailable, kept without it: Error: no files",
  "fetch PR 5/5 · 100% #5 · comments/reviews cache · download diff",
  "fetch 5 comments left out of rule learning: not by an owner, member or collaborator, or by the App's own bot",
  'result {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"2","headSha":"h2","labels":[],"additions":2,"deletions":1,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h2","changesRequested":false}',
  'result {"number":4,"title":"T4","body":"","state":"","merged":false,"updatedAt":"2","headSha":"h4b","labels":[],"additions":2,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h4b","changesRequested":false}',
  'result {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","changesRequested":false}',
  'result {"number":3,"title":"T3","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h3","labels":[],"additions":0,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h3","changesRequested":false}',
  'result {"number":5,"title":"T5","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h5","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":[],"diff":"","changesRequested":false}',
  'cache {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"2","headSha":"h2","labels":[],"additions":2,"deletions":1,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":["",""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h2","changesRequested":false}',
  'cache {"number":4,"title":"T4","body":"","state":"","merged":false,"updatedAt":"2","headSha":"h4b","labels":[],"additions":2,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":["",""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h4b","changesRequested":false}',
  'cache {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":3,"title":"T3","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h3","labels":[],"additions":0,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":["",""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h3","changesRequested":false}',
  'cache {"number":5,"title":"T5","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h5","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":["",""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":[],"diff":"","changesRequested":false}',
  "== only",
  "progress still running reading repository metadata",
  "request repos/fixture/only",
  "fetch pull request listing · states all · window any age · concurrency=1",
  "progress still running listing pull requests · page 0 · fetched 0",
  "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
  "fetch pull request listing · page 1 · fetched 2 · total unknown",
  "fetch 2 pull requests · concurrency=1",
  "progress still running pull requests 0/2 · 0% · concurrency=1",
  "pages pulls/1/reviews",
  "progress still running pull requests 0/2 · 0% · concurrency=1",
  "pages issues/1/comments",
  "progress still running pull requests 0/2 · 0% · concurrency=1",
  "pages pulls/1/comments",
  "progress still running PR #1 · download comments/reviews · download diff · 0/2 · 0%",
  "pages pulls/1/files",
  "fetch PR 1/2 · 50% #1 · download comments/reviews · download diff",
  "progress still running pull requests 1/2 · 50%",
  "pages pulls/2/reviews",
  "fetch PR 2/2 · 100% #2 · dropped download · diff disabled",
  "fetch 1 comment left out of rule learning: not by an owner, member or collaborator, or by the App's own bot",
  "fetch only request-changed pr · kept 1 · dropped 1",
  'result {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":true,"commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}]}',
  'cache {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":true,"commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}]}',
  'cache {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h2","labels":[],"additions":1,"deletions":0,"comments":[],"reviewComments":[],"reviews":["review"],"changedFiles":[],"diff":"","reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  "== only",
  "progress still running reading repository metadata",
  "request repos/fixture/only",
  "fetch pull request listing · states all · window any age · concurrency=1",
  "progress still running listing pull requests · page 0 · fetched 0",
  "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
  "fetch pull request listing · page 1 · fetched 1 · cache catch-up",
  "fetch pull request listing · reused 1 cached PRs · 2 total",
  "fetch 2 pull requests · concurrency=1",
  "fetch PR 1/2 · 50% #1 · comments/reviews cache · diff cache",
  "fetch PR 2/2 · 100% #2 · dropped cache · diff disabled",
  "fetch 1 comment left out of rule learning: not by an owner, member or collaborator, or by the App's own bot",
  "fetch only request-changed pr · kept 1 · dropped 1",
  'result {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","changesRequested":true}',
  'cache {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":true,"commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}]}',
  'cache {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h2","labels":[],"additions":1,"deletions":0,"comments":[],"reviewComments":[],"reviews":["review"],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":[],"diff":"","changesRequested":false}',
  "== only",
  "progress still running reading repository metadata",
  "request repos/fixture/only",
  "fetch pull request listing · states all · window any age · concurrency=1",
  "progress still running listing pull requests · page 0 · fetched 0",
  "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
  "fetch pull request listing · page 1 · fetched 1 · cache catch-up",
  "fetch pull request listing · reused 1 cached PRs · 2 total",
  "fetch 2 pull requests · concurrency=1",
  "progress still running pull requests 0/2 · 0% · concurrency=1",
  "pages pulls/1/reviews",
  "fetch PR 1/2 · 50% #1 · comments/reviews cache · diff cache",
  "fetch PR 2/2 · 100% #2 · dropped cache · diff disabled",
  "fetch 1 comment left out of rule learning: not by an owner, member or collaborator, or by the App's own bot",
  "fetch only request-changed pr · kept 1 · dropped 1",
  'result {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":[""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","changesRequested":true}',
  'cache {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"commentUrls":["",""],"reviewCommentUrls":[""],"reviewUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":["a.ts"],"diff":"FILE: a.ts\\n@@ h1","changesRequested":true}',
  'cache {"number":2,"title":"T2","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h2","labels":[],"additions":1,"deletions":0,"comments":[],"reviewComments":[],"reviews":["review"],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changedFiles":[],"diff":"","changesRequested":false}',
  "== nodiff",
  "progress still running reading repository metadata",
  "request repos/fixture/nodiff",
  "fetch pull request listing · states all · window any age · concurrency=1",
  "progress still running listing pull requests · page 0 · fetched 0",
  "request pulls?state=all&sort=updated&direction=desc&per_page=100&page=1",
  "fetch pull request listing · page 1 · fetched 1 · total unknown",
  "fetch 1 pull requests · concurrency=1",
  "progress still running pull requests 0/1 · 0% · concurrency=1",
  "pages issues/1/comments",
  "progress still running pull requests 0/1 · 0% · concurrency=1",
  "pages pulls/1/comments",
  "progress still running pull requests 0/1 · 0% · concurrency=1",
  "pages pulls/1/reviews",
  "fetch PR 1/1 · 100% #1 · download comments/reviews · diff disabled",
  "fetch 1 comment left out of rule learning: not by an owner, member or collaborator, or by the App's own bot",
  'result {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment"],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":[""],"commentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
  'cache {"number":1,"title":"T1","body":"","state":"","merged":false,"updatedAt":"1","headSha":"h1","labels":[],"additions":1,"deletions":0,"comments":["comment",""],"reviewComments":["a.ts:1 inline"],"reviews":["review"],"changedFiles":[],"diff":"","commentUrls":["",""],"commentAuthors":[{"login":"dev","association":"MEMBER"},{"login":"dev","association":"NONE"}],"reviewCommentUrls":[""],"reviewCommentAuthors":[{"login":"dev","association":"MEMBER"}],"reviewUrls":[""],"reviewAuthors":[{"login":"dev","association":"MEMBER"}],"changesRequested":false}',
];
