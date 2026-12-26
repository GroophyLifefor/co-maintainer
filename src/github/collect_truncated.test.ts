/** A repository whose recursive Git tree answer comes back `truncated: true`.
 * GitHub then only lists part of the files there, and the rest has to be read
 * from the subtrees. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSource } from "./collect.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { GitHubClient } from "../types.ts";

isolateTestFile();

const FILES = [
  "README.md",
  "package.json",
  "docs/CONTRIBUTING.md",
  "packages/core/package.json",
  "packages/core/src/index.ts",
  "packages/core/src/deep/er/impl.ts",
  "packages/web/README.md",
  "packages/web/src/app.ts",
  "zeta/last.ts",
];

/** What the cut off recursive answer still lists. */
const LISTED = ["README.md", "package.json", "docs/CONTRIBUTING.md"];

type Entry = { path: string; type: "blob" | "tree"; sha: string };

const blobSha = (path: string) => `blob:${path}`;
const treeShaOf = (dir: string) => `tree-${dir.replaceAll("/", "-") || "root"}`;

/** The entries below `dir`, with paths relative to it, as GitHub sends them. */
function entries(dir: string, recursive: boolean): Entry[] {
  const prefix = dir ? `${dir}/` : "";
  const found = new Map<string, Entry>();
  for (const file of FILES.filter((path) => path.startsWith(prefix))) {
    const parts = file.slice(prefix.length).split("/");
    const depth = recursive ? parts.length : 1;
    for (let length = 1; length <= depth; length++) {
      const path = parts.slice(0, length).join("/");
      const full = `${prefix}${path}`;
      found.set(
        path,
        length === parts.length
          ? { path, type: "blob", sha: blobSha(full) }
          : { path, type: "tree", sha: treeShaOf(full) },
      );
    }
  }
  return [...found.values()];
}

type Fake = {
  client: GitHubClient;
  treeCalls: string[];
  contents: string[];
};

/** `truncated` cuts off the recursive answer for the whole repository.
 * `fails` says which of the other tree calls GitHub cannot serve. */
function fakeGitHub(
  options: { truncated?: boolean; fails?: (dir: string) => boolean } = {},
): Fake {
  const truncated = options.truncated ?? true;
  const treeCalls: string[] = [];
  const contents: string[] = [];
  const dirs = new Set(
    FILES.flatMap((file) => {
      const parts = file.split("/").slice(0, -1);
      return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    }),
  );
  const client: GitHubClient = {
    async request<T>(endpoint: string): Promise<T> {
      if (endpoint === "repos/fixture/repo") {
        return { default_branch: "main" } as T;
      }
      const tree = /^repos\/fixture\/repo\/git\/trees\/([^?]+)(\?.*)?$/.exec(
        endpoint,
      );
      if (tree) {
        treeCalls.push(endpoint);
        const ref = decodeURIComponent(tree[1]!);
        const recursive = /[?&]recursive=/.test(tree[2] ?? "");
        const isRoot = ref === "main" || ref === treeShaOf("");
        const dir = isRoot
          ? ""
          : [...dirs].find((name) => treeShaOf(name) === ref);
        if (dir === undefined) throw new Error(`unknown tree: ${ref}`);
        if (isRoot && recursive) {
          const all = entries("", true);
          return {
            sha: treeShaOf(""),
            truncated,
            tree: truncated
              ? all.filter(
                  (entry) =>
                    LISTED.includes(entry.path) || entry.path === "docs",
                )
              : all,
          } as T;
        }
        if (options.fails?.(dir)) {
          throw new Error(`GitHub 422 for ${endpoint}`);
        }
        return {
          sha: treeShaOf(dir),
          truncated: false,
          tree: entries(dir, recursive),
        } as T;
      }
      if (endpoint.includes("/contents/")) {
        contents.push(endpoint);
        return { content: btoa("content") } as T;
      }
      throw new Error(`unexpected endpoint: ${endpoint}`);
    },
    async pages<T>(): Promise<T[]> {
      return [];
    },
  };
  return { client, treeCalls, contents };
}

test("a truncated tree is completed from the subtrees", async () => {
  const { client } = fakeGitHub();
  const source = await collectSource(client, testOptions());
  assert.deepEqual([...source.tree].sort(), [...FILES].sort());
  assert.deepEqual(
    source.treeSha,
    Object.fromEntries(FILES.map((path) => [path, blobSha(path)])),
  );
  // Files the cut off answer did not list are read like any other.
  assert.equal(source.files["packages/core/src/deep/er/impl.ts"], "content");
  assert.equal(source.files["packages/web/README.md"], "content");
  assert.equal(source.files["zeta/last.ts"], "content");
});

test("when every subtree call fails the listed files are still collected", async () => {
  const { client, treeCalls } = fakeGitHub({ fails: () => true });
  const source = await collectSource(client, testOptions());
  assert.ok(treeCalls.length > 1, "the missing part was never asked for");
  for (const path of LISTED) {
    assert.ok(source.tree.includes(path), `${path} was lost`);
  }
});

test("when one subtree fails the other subtrees are still collected", async () => {
  const { client } = fakeGitHub({
    fails: (dir) => dir === "packages/web" || dir.startsWith("packages/web/"),
  });
  const source = await collectSource(client, testOptions());
  for (const path of FILES.filter(
    (file) => !file.startsWith("packages/web/"),
  )) {
    assert.ok(source.tree.includes(path), `${path} was not collected`);
  }
});
