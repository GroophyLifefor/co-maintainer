import { deepStrictEqual, rejects } from "node:assert";
import { test } from "node:test";
import { collectSource } from "./collect.ts";
import { cacheGet, cacheSet } from "../store/cache_db.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { withLogSink } from "../util/log.ts";
import type { GitHubClient, Json, Options } from "../types.ts";

isolateTestFile();

const NOW = new Date().toISOString();
const OLD = "2000-01-01T00:00:00Z";

function pull(number: number, extra: Json = {}): Json {
  return {
    number,
    title: `T${number}`,
    state: "open",
    updated_at: NOW,
    head: { sha: `h${number}` },
    additions: 1,
    deletions: 0,
    ...extra,
  };
}

function full(first: number): Json[] {
  return Array.from({ length: 100 }, (_, index) => pull(first + index));
}

/** Runs the listing against REST pages and records what happens in order. */
async function list(
  repo: string,
  pages: unknown[],
  overrides: Partial<Options> = {},
  graphql?: (query: string) => unknown,
): Promise<{ events: string[]; numbers: number[] }> {
  const events: string[] = [];
  const client: GitHubClient = {
    async request<T>(endpoint: string): Promise<T> {
      if (endpoint === `repos/${repo}`) return { default_branch: "main" } as T;
      if (endpoint.includes("/pulls?")) {
        events.push(`request ${endpoint.slice(`repos/${repo}/`.length)}`);
        const page = Number(/&page=(\d+)/.exec(endpoint)![1]);
        return (pages[page - 1] ?? []) as T;
      }
      return pull(Number(endpoint.split("/").pop())) as T;
    },
    async pages<T>(): Promise<T[]> {
      return [];
    },
    ...(graphql
      ? {
          async write<T>(_endpoint: string, body: unknown): Promise<T> {
            return graphql(String((body as Json).query)) as T;
          },
        }
      : {}),
  };
  const source = await withLogSink(
    (phase, message) => {
      if (message.startsWith("pull request listing") || phase === "github") {
        events.push(`${phase} ${message}`);
      }
    },
    () =>
      collectSource(
        client,
        testOptions({
          repo,
          includeCodebase: false,
          includePullRequests: true,
          ...overrides,
        }),
      ),
  );
  return { events, numbers: source.pullRequests.map((pr) => pr.number) };
}

async function saved(repo: string): Promise<Json> {
  return JSON.parse((await cacheGet("pr-listing", repo))!) as Json;
}

const url = (state: string, page: number) =>
  `request pulls?state=${state}&sort=updated&direction=desc&per_page=100&page=${page}`;

test("REST pages are asked in batches and read in order", async () => {
  const repo = "fixture/batches";
  const { events, numbers } = await list(
    repo,
    [full(1), full(101), [pull(201)], full(301), full(401)],
    { ghConcurrent: 2 },
  );
  deepStrictEqual(events, [
    "fetch pull request listing · states all · window any age · concurrency=2",
    url("all", 1),
    "fetch pull request listing · page 1 · fetched 100 · total unknown",
    url("all", 2),
    url("all", 3),
    "fetch pull request listing · page 2 · fetched 200 · total unknown",
    "fetch pull request listing · page 3 · fetched 201 · total unknown",
  ]);
  deepStrictEqual(numbers.length, 201);
  deepStrictEqual(((await saved(repo)).items as Json[]).length, 201);
});

test("the progress text is the last page's line", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const beats: string[] = [];
  const pages = [full(1), [pull(101)]];
  const second = pages[1];
  Object.defineProperty(pages, 1, {
    get: () => {
      t.mock.timers.tick(15_000);
      return second;
    },
  });
  await withLogSink(
    (phase, message) => {
      if (phase === "progress") {
        beats.push(message.replace(/ · \d+s elapsed$/, ""));
      }
    },
    () =>
      collectSource(
        {
          async request<T>(endpoint: string): Promise<T> {
            if (!endpoint.includes("/pulls?")) return {} as T;
            const page = Number(/&page=(\d+)/.exec(endpoint)![1]);
            return pages[page - 1] as T;
          },
          async pages<T>(): Promise<T[]> {
            return [];
          },
        },
        testOptions({
          repo: "fixture/progress",
          includeCodebase: false,
          includePullRequests: true,
        }),
      ),
  );
  deepStrictEqual(
    beats[0],
    "still running pull request listing · page 1 · fetched 100 · total unknown",
  );
});

test("an empty or unreadable page ends the listing", async () => {
  const { events, numbers } = await list("fixture/empty", [
    full(1),
    { message: "not a list" },
  ]);
  deepStrictEqual(events.slice(-2), [
    url("all", 2),
    "fetch pull request listing · page 2 · fetched 100 · done",
  ]);
  deepStrictEqual(numbers.length, 100);
});

test("the window stops the page and the states filter it", async () => {
  const repo = "fixture/window";
  const { events, numbers } = await list(
    repo,
    [
      [
        pull(1, { state: "closed" }),
        pull(2),
        pull(3, { state: "closed", merged_at: NOW }),
        pull(4, { updated_at: OLD }),
        pull(5, { state: "closed" }),
      ],
    ],
    { maxPrMonths: 1, prState: ["closed"] },
  );
  deepStrictEqual(events, [
    "fetch pull request listing · states closed · window last 1 month · concurrency=1",
    url("closed", 1),
    "fetch pull request listing · page 1 · fetched 1 · window reached",
  ]);
  deepStrictEqual(numbers, [1]);
  const listing = await saved(repo);
  deepStrictEqual(
    [listing.maxPrMonths, listing.states, listing.items],
    [1, "closed", [pull(1, { state: "closed" })]],
  );
});

test("only cached pull requests inside the window and states are reused", async () => {
  const repo = "fixture/reuse";
  await cacheSet(
    "pr-listing",
    repo,
    JSON.stringify({
      maxPrMonths: 0,
      states: "open",
      items: [
        pull(1),
        pull(2),
        pull(3, { updated_at: OLD }),
        pull(4, { state: "closed" }),
      ],
    }),
  );
  const { events, numbers } = await list(repo, [[pull(1), pull(9)]], {
    maxPrMonths: 2,
    prState: ["open"],
  });
  deepStrictEqual(events, [
    "fetch pull request listing · states open · window last 2 months · concurrency=1",
    url("open", 1),
    "fetch pull request listing · page 1 · fetched 1 · cache catch-up",
    "fetch pull request listing · reused 1 cached PRs · 2 total",
  ]);
  deepStrictEqual(numbers, [1, 2]);
});

test("a GraphQL listing that fails drops what it read and asks REST", async () => {
  const repo = "fixture/fallback";
  let listings = 0;
  const { events, numbers } = await list(repo, [[pull(9)]], {}, (query) => {
    if (query.includes("issueCount")) {
      return { data: { c0: { issueCount: 1234 } } };
    }
    if (++listings === 2) return { errors: [{ message: "server busy" }] };
    return {
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: true, endCursor: "c1" },
            nodes: [{ number: 2, updatedAt: NOW, state: "OPEN" }],
          },
        },
      },
    };
  });
  deepStrictEqual(
    events.map((line) => line.replace(/(REST:).*/, "$1")),
    [
      "fetch pull request listing · states all · window any age · concurrency=1",
      "fetch pull request listing · page 1 · fetched 1 / 1,234 · listing",
      "github listing pull requests with GraphQL failed, reading it with REST:",
      url("all", 1),
      "fetch pull request listing · page 1 · fetched 1 / 1,234 · listing",
    ],
  );
  deepStrictEqual(numbers, [9]);
});

test("a failed REST page stops the run and saves no listing", async () => {
  const repo = "fixture/broken";
  const pages = [full(1)];
  Object.defineProperty(pages, 1, {
    get: () => {
      throw new Error("no page");
    },
  });
  await rejects(list(repo, pages), /^Error: no page$/);
  deepStrictEqual(await cacheGet("pr-listing", repo), undefined);
});
