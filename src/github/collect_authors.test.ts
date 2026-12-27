/** Review rules are learned only from people with write access.
 *
 * A comment, inline review comment or review reaches the extraction prompt
 * only when its `author_association` is OWNER, MEMBER or COLLABORATOR and the
 * App's own bot did not write it. GitHub is a fake client and the model only
 * records what it was asked.
 */
import { test } from "node:test";
import { writeUserConfig } from "../config.ts";
import { extractAiFacts } from "../knowledge/synthesis.ts";
import { runInitOrRemake } from "../services/setup.ts";
import { closeAppDb } from "../store/app_db.ts";
import { cacheDeletePrefix, cacheSet } from "../store/cache_db.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { withLogSink } from "../util/log.ts";
import { collectSource } from "./collect.ts";
import type { Source } from "../knowledge/types.ts";
import type { AiProvider, GitHubClient, Json, Options } from "../types.ts";

isolateTestFile();

const BOT = "co-maintainer[bot]";
const UPDATED = "2026-01-02T00:00:00Z";

type Kind = "comments" | "reviewComments" | "reviews";
const KINDS: Kind[] = ["comments", "reviewComments", "reviews"];

type Entry = { login: string; association: string; text: string };

type Discussion = Record<Kind, Entry[]>;

/** One entry of each kind for each author, with a text that names both. */
function discussionBy(authors: [string, string][]): Discussion {
  const entries = (kind: Kind): Entry[] =>
    authors.map(([login, association]) => ({
      login,
      association,
      text: marker(kind, login),
    }));
  return {
    comments: entries("comments"),
    reviewComments: entries("reviewComments"),
    reviews: entries("reviews"),
  };
}

function marker(kind: Kind, login: string): string {
  return `said-in-${kind}-by-${login.replace(/\W+/g, "-")}-end`;
}

function restEntry(kind: Kind, entry: Entry, index: number): Json {
  return {
    body: entry.text,
    html_url: `https://github.example/${kind}/${index}`,
    user: {
      login: entry.login,
      type: entry.login.endsWith("[bot]") ? "Bot" : "User",
    },
    author_association: entry.association,
    ...(kind === "reviewComments" ? { path: "src/app.ts", line: 3 } : {}),
    ...(kind === "reviews" ? { state: "COMMENTED" } : {}),
  };
}

/** A repository with one merged pull request, read over REST. */
class RestClient implements GitHubClient {
  discussionCalls: Kind[] = [];
  listed = true;
  private repo: string;
  private discussion: Discussion;

  constructor(repo: string, discussion: Discussion) {
    this.repo = repo;
    this.discussion = discussion;
  }

  async botLogin(): Promise<string> {
    return BOT;
  }

  async request<T>(endpoint: string): Promise<T> {
    if (endpoint === `repos/${this.repo}`) {
      return { default_branch: "main", full_name: this.repo } as T;
    }
    if (endpoint.startsWith(`repos/${this.repo}/pulls?`)) {
      return (
        this.listed && /[?&]page=1\b/.test(endpoint)
          ? [
              {
                number: 1,
                title: "Change",
                body: "body",
                state: "closed",
                merged_at: UPDATED,
                updated_at: UPDATED,
                head: { sha: "head-1" },
                additions: 1,
                deletions: 1,
                labels: [],
              },
            ]
          : []
      ) as T;
    }
    throw new Error(`unexpected request: ${endpoint}`);
  }

  async pages<T>(endpoint: string): Promise<T[]> {
    const kind: Kind | undefined = /\/issues\/1\/comments/.test(endpoint)
      ? "comments"
      : /\/pulls\/1\/comments/.test(endpoint)
        ? "reviewComments"
        : /\/pulls\/1\/reviews/.test(endpoint)
          ? "reviews"
          : undefined;
    if (!kind) return [];
    this.discussionCalls.push(kind);
    return this.discussion[kind].map((entry, index) =>
      restEntry(kind, entry, index),
    ) as T[];
  }
}

/** The same repository, listed with its discussion in one GraphQL page. */
class GraphqlClient extends RestClient {
  private entries: Discussion;

  constructor(repo: string, discussion: Discussion) {
    super(repo, discussion);
    this.entries = discussion;
  }

  async write<T>(_endpoint: string, body: unknown): Promise<T> {
    const query = String((body as Json).query ?? "");
    if (!query.includes("pullRequests(")) {
      return { errors: [{ message: "only the listing is served" }] } as T;
    }
    // GraphQL names a bot without the `[bot]` suffix.
    const node = (kind: Kind) => (entry: Entry, index: number) => ({
      body: entry.text,
      url: `https://github.example/${kind}/${index}`,
      createdAt: UPDATED,
      author: {
        login: entry.login.replace(/\[bot\]$/, ""),
        __typename: entry.login.endsWith("[bot]") ? "Bot" : "User",
      },
      authorAssociation: entry.association,
    });
    const connection = (nodes: unknown[]) => ({
      totalCount: nodes.length,
      nodes,
    });
    return {
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 1,
                title: "Change",
                body: "body",
                state: "MERGED",
                mergedAt: UPDATED,
                updatedAt: UPDATED,
                headRefOid: "head-1",
                additions: 1,
                deletions: 1,
                labels: { nodes: [] },
                comments: connection(
                  this.entries.comments.map(node("comments")),
                ),
                reviews: connection(
                  this.entries.reviews.map((entry, index) => ({
                    ...node("reviews")(entry, index),
                    state: "COMMENTED",
                  })),
                ),
                reviewThreads: connection(
                  this.entries.reviewComments.map((entry, index) => ({
                    comments: connection([
                      {
                        ...node("reviewComments")(entry, index),
                        path: "src/app.ts",
                        line: 3,
                        originalLine: 3,
                      },
                    ]),
                  })),
                ),
              },
            ],
          },
        },
      },
    } as T;
  }
}

function freshRepo(): string {
  return `acme/authors-${crypto.randomUUID()}`;
}

function collectOptions(repo: string): Options {
  return testOptions({
    repo,
    includeCodebase: false,
    includePullRequests: true,
  });
}

async function collect(client: GitHubClient, repo: string): Promise<Source> {
  let source: Source | undefined;
  await withLogSink(
    () => {},
    async () => {
      source = await collectSource(client, collectOptions(repo));
    },
  );
  return source!;
}

/** The pull request extraction prompt built from `source`. A repository name
 * of its own keeps an earlier answer in the AI cache out of the way. */
async function extractionPrompt(source: Source): Promise<string> {
  const prompts: string[] = [];
  const provider: AiProvider = {
    async complete(request) {
      prompts.push(request.prompt ?? "");
      return {
        text: "[]",
        provider: "openrouter",
        model: "fake",
        tokensIn: 1,
        tokensOut: 1,
      };
    },
  };
  await withLogSink(
    () => {},
    async () => {
      await extractAiFacts(
        provider,
        freshRepo(),
        source,
        testOptions({ includeCodebase: false, includePullRequests: true }),
      );
    },
  );
  const found = prompts.filter((prompt) => prompt.includes("PULL REQUEST:"));
  if (found.length !== 1) {
    throw new Error(`want one pull request prompt, got ${found.length}`);
  }
  return found[0]!;
}

function assertAuthors(
  prompt: string,
  want: { kept: string[]; leftOut: string[] },
): void {
  const problems: string[] = [];
  for (const kind of KINDS) {
    for (const login of want.kept) {
      if (!prompt.includes(marker(kind, login))) {
        problems.push(`missing: ${kind} by ${login}`);
      }
    }
    for (const login of want.leftOut) {
      if (prompt.includes(marker(kind, login))) {
        problems.push(`sent to the model: ${kind} by ${login}`);
      }
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
}

const CONTRIBUTOR_MEMBER_BOT: [string, string][] = [
  ["outside-contributor", "CONTRIBUTOR"],
  ["team-member", "MEMBER"],
  [BOT, "MEMBER"],
];

test("only the member's entries reach the prompt, not a contributor's or the bot's", async () => {
  const repo = freshRepo();
  const client = new RestClient(repo, discussionBy(CONTRIBUTOR_MEMBER_BOT));
  assertAuthors(await extractionPrompt(await collect(client, repo)), {
    kept: ["team-member"],
    leftOut: ["outside-contributor", BOT],
  });
});

test("a GraphQL listing is filtered by author the same way", async () => {
  const repo = freshRepo();
  const client = new GraphqlClient(repo, discussionBy(CONTRIBUTOR_MEMBER_BOT));
  assertAuthors(await extractionPrompt(await collect(client, repo)), {
    kept: ["team-member"],
    leftOut: ["outside-contributor", BOT],
  });
});

test("OWNER and COLLABORATOR are kept, NONE and FIRST_TIME_CONTRIBUTOR are not", async () => {
  const repo = freshRepo();
  const client = new RestClient(
    repo,
    discussionBy([
      ["repo-owner", "OWNER"],
      ["invited-collaborator", "COLLABORATOR"],
      ["passer-by", "NONE"],
      ["first-timer", "FIRST_TIME_CONTRIBUTOR"],
    ]),
  );
  assertAuthors(await extractionPrompt(await collect(client, repo)), {
    kept: ["repo-owner", "invited-collaborator"],
    leftOut: ["passer-by", "first-timer"],
  });
});

test("a pull request cached without authors is read again once, then filtered", async () => {
  const repo = freshRepo();
  const authors: [string, string][] = [
    ["passer-by", "NONE"],
    ["team-member", "MEMBER"],
  ];
  const discussion = discussionBy(authors);
  const texts = (kind: Kind) => discussion[kind].map((entry) => entry.text);
  const urls = (kind: Kind) =>
    discussion[kind].map(
      (_, index) => `https://github.example/${kind}/${index}`,
    );
  // The row an earlier version wrote: current, with links, without authors.
  await cacheDeletePrefix("pr", `${repo}:`);
  await cacheSet(
    "pr",
    `${repo}:1`,
    JSON.stringify({
      number: 1,
      title: "Change",
      body: "body",
      state: "closed",
      merged: true,
      mergedAt: UPDATED,
      updatedAt: UPDATED,
      headSha: "head-1",
      labels: [],
      additions: 1,
      deletions: 1,
      comments: texts("comments"),
      reviewComments: texts("reviewComments"),
      reviews: texts("reviews"),
      commentUrls: urls("comments"),
      reviewCommentUrls: urls("reviewComments"),
      reviewUrls: urls("reviews"),
      changesRequested: false,
      changedFiles: [],
      diff: "",
    }),
  );
  const client = new RestClient(repo, discussion);
  const want = { kept: ["team-member"], leftOut: ["passer-by"] };

  const first = await collect(client, repo);
  const calls = [...client.discussionCalls].sort().join(",");
  if (calls !== [...KINDS].sort().join(",")) {
    throw new Error(`want each part read once, read: ${calls || "nothing"}`);
  }
  assertAuthors(await extractionPrompt(first), want);

  client.discussionCalls = [];
  const second = await collect(client, repo);
  if (client.discussionCalls.length) {
    throw new Error(`read again: ${client.discussionCalls.join(",")}`);
  }
  assertAuthors(await extractionPrompt(second), want);
});

/** Answers every model call the run makes through `fetch`. */
function fakeModel(): typeof fetch {
  return (async (_input: unknown, init?: { body?: unknown }) => {
    const prompt = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: prompt.includes("JSON array")
                ? "[]"
                : "## Section\n\n- Follow the repository convention.\n",
            },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
}

test("sync prints how many comments were left out", async () => {
  const root = tempDirSync();
  const names = ["CM_CONFIG_PATH", "CM_APP_DB", "CM_REPOS_DIR"] as const;
  const saved = names.map((name) => [name, getEnv(name)] as const);
  setEnv("CM_CONFIG_PATH", `${root}/config.json`);
  setEnv("CM_APP_DB", `${root}/app.db`);
  setEnv("CM_REPOS_DIR", `${root}/repos`);
  const previousFetch = globalThis.fetch;
  const previousLog = console.log;
  const previousError = console.error;
  try {
    await closeAppDb();
    await writeUserConfig({
      ai: "openrouter",
      token: "fake-key",
      lowModel: "low/model",
      highModel: "high/model",
    });
    globalThis.fetch = fakeModel();
    const repo = freshRepo();
    // Seven entries from outside: three comments, two inline, two reviews.
    const outside = (kind: Kind, count: number): Entry[] =>
      Array.from({ length: count }, (_, index) => ({
        login: `passer-by-${index}`,
        association: "NONE",
        text: marker(kind, `passer-by-${index}`),
      }));
    const member = discussionBy([["team-member", "MEMBER"]]);
    const client = new RestClient(repo, {
      comments: [...member.comments, ...outside("comments", 3)],
      reviewComments: [
        ...member.reviewComments,
        ...outside("reviewComments", 2),
      ],
      reviews: [...member.reviews, ...outside("reviews", 2)],
    });
    const options = testOptions({
      repo,
      ai: "openrouter",
      aiToken: "fake-key",
      lowModel: "low/model",
      highModel: "high/model",
      includeCodebase: false,
      includePullRequests: true,
    });
    const lines: string[] = [];
    const print = (...parts: unknown[]) => void lines.push(parts.join(" "));
    const run = (command: Options["command"]) =>
      withLogSink(
        (phase, message) => void lines.push(`[${phase}] ${message}`),
        () => runInitOrRemake({ ...options, command }, undefined, client),
      );
    console.log = print;
    console.error = print;
    // The pull request appears after init, so sync is the run that reads it.
    client.listed = false;
    await run("init");
    lines.length = 0;
    client.listed = true;
    await run("remake");
    const reported = lines.some(
      (line) =>
        /\b7\b/.test(line) &&
        /comment/i.test(line) &&
        /left out|skipped|excluded|ignored|dropped/i.test(line),
    );
    if (!reported) {
      throw new Error(`no count of 7 left out comments:\n${lines.join("\n")}`);
    }
  } finally {
    console.log = previousLog;
    console.error = previousError;
    globalThis.fetch = previousFetch;
    await closeAppDb();
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
  }
});
