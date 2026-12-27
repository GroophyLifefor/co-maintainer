/** `init --exclude-pr` and `LEARNED_PRS.json`: a left-out pull request is
 * never read and never reaches a prompt, and every build writes the numbers
 * it learned from. GitHub and the AI are both answered through a fake
 * `fetch`, in a sandbox of the test's own. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeUserConfig } from "../config.ts";
import { closeAppDb } from "../store/app_db.ts";
import { runInitOrRemake } from "./setup.ts";
import { testOptions } from "../testing/helpers.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { withLogSink } from "../util/log.ts";
import { readTextFile, remove } from "../util/runtime.ts";
import { LEARNED_PRS_FILE } from "../knowledge/learned_prs.ts";
import type { Options } from "../types.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const NUMBERS = [1, 2, 3];
const updatedAt = new Date().toISOString();

function listedPr(number: number) {
  return {
    number,
    title: `Change ${number}`,
    body: "",
    state: "closed",
    merged_at: updatedAt,
    updated_at: updatedAt,
    head: { sha: `sha-${number}` },
    labels: [],
    additions: 1,
    deletions: 1,
  };
}

type Seen = { urls: string[]; prompts: string[] };

function fakeFetch(repo: string, seen: Seen): typeof fetch {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    seen.urls.push(url);
    let body: unknown = { default_branch: "main", full_name: repo };
    if (url.includes("chat/completions")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { content?: unknown }[];
      };
      const prompt = (parsed.messages ?? [])
        .map((message) => String(message.content ?? ""))
        .join("\n");
      seen.prompts.push(prompt);
      body = {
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
      };
    } else if (/\/(pulls|issues)\/\d+\/(comments|reviews)/.test(url)) {
      const number = /\/(\d+)\//.exec(url.slice(url.indexOf(repo)))![1];
      body = url.includes("/reviews")
        ? []
        : [
            {
              body: `review comment from pull request ${number}`,
              path: "src/app.ts",
              line: 1,
              user: { login: "team-member" },
              author_association: "MEMBER",
              html_url: `https://github.com/${repo}/pull/${number}#c`,
            },
          ];
    } else if (/\/pulls\/\d+\/files/.test(url)) {
      body = [];
    } else if (url.includes("/pulls?")) {
      body = url.includes("page=1") ? NUMBERS.map(listedPr) : [];
    } else if (url.includes("/git/trees/")) {
      body = { tree: [{ path: "src/app.ts", type: "blob", sha: "sha-app" }] };
    } else if (url.includes("/contents/")) {
      body = { content: btoa("export function app() {}\n") };
    } else if (url.includes("/commits")) {
      body = [];
    }
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
}

async function withSandbox(
  fn: (sandbox: {
    dir: string;
    seen: Seen;
    run(overrides?: Partial<Options>): Promise<string[]>;
  }) => Promise<void>,
) {
  const root = tempDirSync();
  const repo = `acme/exclude-${crypto.randomUUID()}`;
  const names = [
    "CM_CONFIG_PATH",
    "CM_APP_DB",
    "CM_REPOS_DIR",
    "XDG_CACHE_HOME",
  ] as const;
  const saved = Object.fromEntries(names.map((name) => [name, getEnv(name)]));
  const seen: Seen = { urls: [], prompts: [] };
  const previousFetch = globalThis.fetch;
  const base = testOptions({
    repo,
    auth: "pat",
    githubPat: "test-token",
    ai: "openrouter",
    aiToken: "fake-key",
    lowModel: "low/model",
    highModel: "high/model",
    includeCodebase: true,
    includePullRequests: true,
    includePullRequestChanges: false,
    includeCommitHistory: false,
  });
  try {
    setEnv("CM_CONFIG_PATH", `${root}/config.json`);
    setEnv("CM_APP_DB", `${root}/app.db`);
    setEnv("CM_REPOS_DIR", `${root}/repos`);
    setEnv("XDG_CACHE_HOME", `${root}/cache`);
    await closeAppDb();
    globalThis.fetch = fakeFetch(repo, seen);
    await writeUserConfig({
      auth: "pat",
      githubPat: "test-token",
      ai: "openrouter",
      token: "fake-key",
      lowModel: "low/model",
      highModel: "high/model",
    });
    await fn({
      dir: `${root}/repos/${repo}`,
      seen,
      async run(overrides = {}) {
        const lines: string[] = [];
        const log = console.log;
        console.log = () => {};
        try {
          await withLogSink(
            (phase, message) => void lines.push(`[${phase}] ${message}`),
            () => runInitOrRemake({ ...base, ...overrides }),
          );
        } finally {
          console.log = log;
        }
        return lines;
      },
    });
  } finally {
    // Each step runs even when an earlier one throws, and the first error wins.
    const errors: unknown[] = [];
    globalThis.fetch = previousFetch;
    await closeAppDb().catch((error) => errors.push(error));
    for (const name of names) {
      const value = saved[name];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    await remove(root, { recursive: true }).catch((error) =>
      errors.push(error),
    );
    if (errors.length > 0) throw errors[0];
  }
}

async function learned(dir: string): Promise<unknown> {
  return JSON.parse(await readTextFile(`${dir}/${LEARNED_PRS_FILE}`));
}

test("init --exclude-pr never reads a left-out pull request and writes the numbers it learned from", async () => {
  await withSandbox(async ({ dir, seen, run }) => {
    const lines = await run({ command: "init", excludePrs: [2] });
    assert.ok(
      lines.includes("[fetch] --exclude-pr · left out 1 listed of 1 named"),
      lines.join("\n"),
    );
    assert.deepEqual(await learned(dir), { prs: [1, 3], complete: true });
    assert.equal(
      seen.urls.some((url) => /\/(pulls|issues)\/2\//.test(url)),
      false,
      "pull request 2 was read",
    );
    assert.ok(
      seen.prompts.some((prompt) =>
        prompt.includes("review comment from pull request 1"),
      ),
      "pull request 1 never reached a prompt",
    );
    assert.equal(
      seen.prompts.some((prompt) =>
        prompt.includes("review comment from pull request 2"),
      ),
      false,
      "pull request 2 reached a prompt",
    );
  });
});

test("the option is not saved: a later sync learns from every pull request again", async () => {
  await withSandbox(async ({ dir, run }) => {
    await run({ command: "init", excludePrs: [2] });
    await run({ command: "remake" });
    assert.deepEqual(await learned(dir), { prs: [1, 2, 3], complete: true });
  });
});

test("a build on an earlier one keeps its numbers, and one on a build without a list is not complete", async () => {
  await withSandbox(async ({ dir, run }) => {
    await run({ command: "init" });
    await run({ command: "init", excludePrs: [2] });
    assert.deepEqual(await learned(dir), { prs: [1, 2, 3], complete: true });
    await remove(`${dir}/${LEARNED_PRS_FILE}`);
    await run({ command: "init", excludePrs: [2] });
    assert.deepEqual(await learned(dir), { prs: [1, 3], complete: false });
  });
});
