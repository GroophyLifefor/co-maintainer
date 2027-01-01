/** One codebase fetch seen from outside: the GitHub calls, the log lines, the
 * checkpoints and the answer, in the order the steps make them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSource, type CodebaseCheckpoint } from "./collect.ts";
import { testOptions } from "../testing/helpers.ts";
import { withLogSink } from "../util/log.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { GitHubClient, Json } from "../types.ts";
import type { State } from "../knowledge/types.ts";

isolateTestFile();

const PATHS = [
  "AGENTS.md",
  "README.md",
  "src/a.ts",
  "src/binary.ts",
  "src/gone.ts",
  "src/large.ts",
];

/** `binary.ts` and `gone.ts` have no GraphQL text, and REST cannot read
 * `gone.ts` either. `large.ts` is over the size limit. */
function fakeGitHub(trace: string[]): GitHubClient {
  return {
    async request<T>(endpoint: string): Promise<T> {
      trace.push(`GET ${endpoint}`);
      if (endpoint === "repos/fixture/repo") {
        return { default_branch: "main" } as T;
      }
      if (endpoint.includes("/git/trees/")) {
        return {
          tree: PATHS.map((path) => ({
            type: "blob",
            path,
            sha: `sha:${path}`,
          })),
        } as T;
      }
      if (endpoint.includes("gone.ts")) throw new Error("GitHub 404");
      return { content: btoa("from REST") } as T;
    },
    async pages<T>(): Promise<T[]> {
      return [];
    },
    async write<T>(_endpoint: string, body: unknown): Promise<T> {
      const query = String((body as Json).query);
      const asked = [...query.matchAll(/(f\d+): object\(expression: "main:/g)];
      const paths = [...query.matchAll(/"main:([^"]+)"/g)].map((m) => m[1]!);
      trace.push(`GRAPHQL ${paths.join(" ")}`);
      const repository = Object.fromEntries(
        asked.map((match, index) => {
          const path = paths[index]!;
          const binary = path === "src/binary.ts" || path === "src/gone.ts";
          const text =
            path === "src/large.ts" ? "x".repeat(200_001) : "batched";
          return [match[1]!, { text, isBinary: binary, isTruncated: false }];
        }),
      );
      return { data: { repository } } as T;
    },
  };
}

const previous = {
  source: {
    treeSha: { "README.md": "sha:README.md" },
    files: { "README.md": "cached" },
  },
} as unknown as State;

test("the codebase steps keep their calls, log lines, checkpoints and order", async () => {
  const trace: string[] = [];
  const source = await withLogSink(
    (phase, message) => void trace.push(`[${phase}] ${message}`),
    () =>
      collectSource(
        fakeGitHub(trace),
        testOptions(),
        previous,
        async (data: CodebaseCheckpoint) => {
          trace.push(
            `SAVE ${Object.keys(data.files).join(" ")} | ${Object.keys(data.instructionFiles ?? {}).join(" ")}`,
          );
        },
      ),
  );
  assert.deepEqual(trace, [
    "GET repos/fixture/repo",
    "GET repos/fixture/repo/git/trees/main?recursive=1",
    "[fetch] instruction files · 1 matched",
    "GET repos/fixture/repo/contents/AGENTS.md?ref=main",
    "[fetch] codebase · 5 files · concurrency=1",
    "SAVE  | AGENTS.md",
    "GRAPHQL src/a.ts src/binary.ts src/gone.ts src/large.ts",
    "[fetch] codebase cache 1/5 · 20%: README.md",
    "SAVE README.md | AGENTS.md",
    "[fetch] codebase file 2/5 · 40%: src/a.ts",
    "SAVE README.md src/a.ts | AGENTS.md",
    "GET repos/fixture/repo/contents/src/binary.ts?ref=main",
    "[fetch] codebase file 3/5 · 60%: src/binary.ts",
    "SAVE README.md src/a.ts src/binary.ts | AGENTS.md",
    "GET repos/fixture/repo/contents/src/gone.ts?ref=main",
    "[fetch] codebase file 4/5 · 80%: src/gone.ts",
    "SAVE README.md src/a.ts src/binary.ts | AGENTS.md",
    "[fetch] codebase file 5/5 · 100%: src/large.ts",
    "SAVE README.md src/a.ts src/binary.ts | AGENTS.md",
  ]);
  assert.deepEqual(source.files, {
    "README.md": "cached",
    "src/a.ts": "batched",
    "src/binary.ts": "from REST",
  });
  assert.deepEqual(source.instructionFiles, { "AGENTS.md": "from REST" });
});

test("a checkpoint that cannot be saved stops the codebase fetch", async () => {
  await assert.rejects(
    collectSource(fakeGitHub([]), testOptions(), previous, async () => {
      throw new Error("disk full");
    }),
    /disk full/,
  );
});

test("the REST reads stay within the concurrency limit", async () => {
  const fake = fakeGitHub([]);
  let running = 0;
  let most = 0;
  const client: GitHubClient = {
    pages: fake.pages,
    async request<T>(endpoint: string): Promise<T> {
      if (!endpoint.includes("/contents/")) return fake.request<T>(endpoint);
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return { content: btoa("from REST") } as T;
    },
  };
  await collectSource(client, testOptions({ ghConcurrent: 3 }));
  assert.equal(most, 3);
});
