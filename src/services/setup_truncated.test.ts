/** `init` and `sync` on a repository whose file tree GitHub cuts off. GitHub
 * is a fake client and the AI a fake `fetch`. Config, app.db, the guide
 * directory and cache.db all live in a temp home. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeUserConfig } from "../config.ts";
import { closeAppDb } from "../store/app_db.ts";
import { runInitOrRemake } from "./setup.ts";
import { testOptions } from "../testing/helpers.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { withLogSink } from "../util/log.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { GitHubClient, Options } from "../types.ts";

isolateTestFile();

type World = {
  /** The recursive answer for the whole repository is cut off. */
  truncated: boolean;
  /** Every other tree call fails. */
  subtreesFail: boolean;
};

function fakeClient(
  repo: string,
  world: World,
  treeCalls: string[],
): GitHubClient {
  const blob = (path: string) => ({ path, type: "blob", sha: `sha-${path}` });
  const dir = { path: "src", type: "tree", sha: "tree-src" };
  return {
    async request<T>(endpoint: string): Promise<T> {
      if (endpoint === `repos/${repo}`) {
        return { default_branch: "main", full_name: repo } as T;
      }
      if (endpoint.startsWith(`repos/${repo}/git/trees/`)) {
        treeCalls.push(endpoint);
        const [ref, query] = endpoint.split("/git/trees/")[1]!.split("?");
        const recursive = /recursive=/.test(query ?? "");
        const isRoot = ref === "main" || ref === "tree-root";
        if (isRoot && recursive) {
          return {
            sha: "tree-root",
            truncated: world.truncated,
            tree: world.truncated
              ? [blob("README.md")]
              : [blob("README.md"), dir, blob("src/app.ts")],
          } as T;
        }
        if (world.subtreesFail) throw new Error(`GitHub 422 for ${endpoint}`);
        if (isRoot) {
          return {
            sha: "tree-root",
            truncated: false,
            tree: [blob("README.md"), dir],
          } as T;
        }
        if (ref === "tree-src") {
          return {
            sha: "tree-src",
            truncated: false,
            tree: [{ path: "app.ts", type: "blob", sha: "sha-src/app.ts" }],
          } as T;
        }
        throw new Error(`unknown tree: ${endpoint}`);
      }
      if (endpoint.includes("/contents/")) {
        return { content: btoa("export function app() {}\n") } as T;
      }
      throw new Error(`unexpected endpoint: ${endpoint}`);
    },
    async pages<T>(): Promise<T[]> {
      return [];
    },
  };
}

const fakeAi = (async (_input: unknown, init?: { body?: unknown }) => {
  const parsed = JSON.parse(String(init?.body ?? "{}")) as {
    messages?: { content?: unknown }[];
  };
  const prompt = (parsed.messages ?? [])
    .map((message) => String(message.content ?? ""))
    .join("\n");
  const content = prompt.includes("JSON array")
    ? "[]"
    : "## Section\n\n- Follow the repository convention.\n";
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
    }),
    { status: 200 },
  );
}) as unknown as typeof fetch;

type Run = {
  /** Every log and console line. */
  lines: string[];
  stdout: string;
};

async function withSandbox(
  fn: (
    world: World,
    run: (overrides: Partial<Options>) => Promise<Run>,
    treeCalls: string[],
  ) => Promise<void>,
) {
  const root = tempDirSync();
  const repo = `acme/big-${crypto.randomUUID()}`;
  const names = [
    "CM_CONFIG_PATH",
    "CM_APP_DB",
    "CM_REPOS_DIR",
    "XDG_CACHE_HOME",
  ] as const;
  const saved = Object.fromEntries(names.map((name) => [name, getEnv(name)]));
  setEnv("CM_CONFIG_PATH", `${root}/config.json`);
  setEnv("CM_APP_DB", `${root}/app.db`);
  setEnv("CM_REPOS_DIR", `${root}/repos`);
  setEnv("XDG_CACHE_HOME", `${root}/cache`);
  await closeAppDb();
  const world: World = { truncated: true, subtreesFail: false };
  const treeCalls: string[] = [];
  const client = fakeClient(repo, world, treeCalls);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fakeAi;
  const settings = {
    auth: "pat",
    githubPat: "test-token",
    ai: "openrouter",
    lowModel: "low/model",
    highModel: "high/model",
  } as const;
  const base = testOptions({
    ...settings,
    repo,
    aiToken: "fake-key",
    includeCodebase: true,
  });
  try {
    await writeUserConfig({ ...settings, token: "fake-key" });
    await fn(
      world,
      async (overrides) => {
        const lines: string[] = [];
        const stdout: string[] = [];
        const original = {
          log: console.log,
          warn: console.warn,
          error: console.error,
        };
        console.log = (...parts: unknown[]) => {
          stdout.push(parts.join(" "));
          lines.push(...parts.join(" ").split("\n"));
        };
        console.warn = console.error = (...parts: unknown[]) =>
          void lines.push(...parts.join(" ").split("\n"));
        try {
          await withLogSink(
            (phase, message) => void lines.push(`[${phase}] ${message}`),
            () => runInitOrRemake({ ...base, ...overrides }, undefined, client),
          );
        } finally {
          Object.assign(console, original);
        }
        return { lines, stdout: stdout.join("\n") };
      },
      treeCalls,
    );
  } finally {
    globalThis.fetch = previousFetch;
    await closeAppDb();
    for (const name of names) {
      const value = saved[name];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
  }
}

/** A line about the file list, not the JSON document that may also name it. */
function assertSaysPartial(run: Run, command: string): void {
  const lines = run.lines.filter((line) => !line.startsWith("{"));
  const output = `${command} output:\n${lines.join("\n")}`;
  assert.ok(
    lines.some((line) => /partial/i.test(line)),
    `no line says the result is partial. ${output}`,
  );
  assert.ok(
    lines.some((line) => /truncated/i.test(line) && /github/i.test(line)),
    `no line says GitHub truncated the file list. ${output}`,
  );
}

function assertSaysNothing(run: Run, command: string): void {
  const said = run.lines.filter(
    (line) => !line.startsWith("{") && /partial|truncat/i.test(line),
  );
  assert.deepEqual(said, [], `${command} reported a partial result`);
}

test("init and sync say the file list is partial when the subtrees fail too", async () => {
  await withSandbox(async (world, run) => {
    world.subtreesFail = true;

    assertSaysPartial(await run({ command: "init" }), "init");
    assertSaysPartial(await run({ command: "remake" }), "sync");

    const init = await run({ command: "init", json: true });
    assertSaysPartial(init, "init --json");
    assert.equal(JSON.parse(init.stdout).partial, true, init.stdout);

    const sync = await run({ command: "remake", json: true });
    assertSaysPartial(sync, "sync --json");
    assert.equal(JSON.parse(sync.stdout).partial, true, sync.stdout);
  });
});

test("a list completed from the subtrees is not reported as partial, a failed one is", async () => {
  await withSandbox(async (world, run) => {
    const complete = await run({ command: "init", json: true });
    assertSaysNothing(complete, "init");
    assert.notEqual(JSON.parse(complete.stdout).partial, true);

    world.subtreesFail = true;
    const partial = await run({ command: "remake", json: true });
    assert.equal(JSON.parse(partial.stdout).partial, true, partial.stdout);

    // The flag belongs to the run, not to the repository.
    world.subtreesFail = false;
    const again = await run({ command: "remake", json: true });
    assertSaysNothing(again, "the next sync");
    assert.notEqual(JSON.parse(again.stdout).partial, true);
  });
});

test("a tree that is not truncated takes one call and is not partial", async () => {
  await withSandbox(async (world, run, treeCalls) => {
    world.truncated = false;
    const init = await run({ command: "init", json: true });
    assert.equal(treeCalls.length, 1, treeCalls.join(" "));
    assertSaysNothing(init, "init");
    assert.notEqual(JSON.parse(init.stdout).partial, true);
  });
});
