import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ensureCodegraphIndex,
  prepareCodegraphTools,
} from "./codegraph_tools.ts";
import {
  createCodegraphRunner,
  LOCAL_CODEGRAPH_DIR,
  SERVER_CODEGRAPH_DIR,
} from "../tools/codegraph_exec.ts";
import { withLogSink } from "../util/log.ts";

const NOTICE = "the repository commits .codegraph, building a new index";

function same(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: got ${a}, want ${b}`);
}

type Call = { args: string[]; committedIndexThere: boolean };

/** A stand-in codegraph binary that records how it was called, and whether the
 * file the repository committed into its index folder was still there. */
function fakeCodegraph(root: string): {
  binary: string;
  calls: () => Call[];
} {
  const script = join(root, "fake.cjs");
  const record = join(root, "calls.jsonl");
  writeFileSync(
    script,
    `const fs = require("node:fs")
const dir = process.env.CODEGRAPH_DIR
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({
  args,
  committedIndexThere: fs.existsSync(dir + "/committed.db"),
}) + "\\n")
if (args[0] === "init") {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(dir + "/built.db", "built")
}
console.log("Indexed 1 files")
`,
  );
  const windows = process.platform === "win32";
  const binary = join(root, windows ? "codegraph.cmd" : "codegraph");
  writeFileSync(
    binary,
    windows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(binary, 0o755);
  return {
    binary,
    calls: () =>
      existsSync(record)
        ? readFileSync(record, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Call)
        : [],
  };
}

/** A checkout with one commit, holding `committed` besides a source file. */
function checkout(root: string, committed: string[]): string {
  const tree = join(root, "tree");
  mkdirSync(tree);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: tree, stdio: "pipe" },
    );
  git("init", "-q");
  for (const file of ["a.ts", ...committed]) {
    mkdirSync(join(tree, file, ".."), { recursive: true });
    writeFileSync(join(tree, file), "from the repository\n");
    git("add", "-f", file);
  }
  git("commit", "-q", "-m", "first");
  return tree;
}

async function serverReview(
  binary: string,
  tree: string,
): Promise<{ tools: number; logs: string[] }> {
  const logs: string[] = [];
  const tools = await withLogSink(
    (_phase, message) => logs.push(message),
    () =>
      prepareCodegraphTools(() => Promise.resolve(tree), {
        detect: () =>
          Promise.resolve({ state: "ok", version: "1.6.0", path: binary }),
      }),
  );
  return { tools: tools.length, logs };
}

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "cm-cg-index-"));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a server review replaces a committed .codegraph with a new index", () =>
  withRoot(async (root) => {
    const { binary, calls } = fakeCodegraph(root);
    const tree = checkout(root, [`${SERVER_CODEGRAPH_DIR}/committed.db`]);

    const { tools, logs } = await serverReview(binary, tree);

    same(
      calls(),
      [{ args: ["init", "."], committedIndexThere: false }],
      "codegraph calls",
    );
    same(logs.filter((line) => line === NOTICE).length, 1, "notice lines");
    if (tools === 0) throw new Error(`no tools: ${logs.join(" | ")}`);
  }));

test("a server review syncs the untracked .codegraph of an earlier review", () =>
  withRoot(async (root) => {
    const { binary, calls } = fakeCodegraph(root);
    const tree = checkout(root, []);

    await serverReview(binary, tree);
    const { logs } = await serverReview(binary, tree);

    same(
      calls().map((call) => call.args),
      [
        ["init", "."],
        ["sync", "."],
      ],
      "codegraph calls",
    );
    same(logs.includes(NOTICE), false, "no notice");
    same(
      existsSync(join(tree, SERVER_CODEGRAPH_DIR, "built.db")),
      true,
      "earlier index kept",
    );
  }));

test("the local index folder is synced and left alone, even when committed", () =>
  withRoot(async (root) => {
    const { binary, calls } = fakeCodegraph(root);
    const tree = checkout(root, [
      `${LOCAL_CODEGRAPH_DIR}/committed.db`,
      `${SERVER_CODEGRAPH_DIR}/committed.db`,
    ]);

    await ensureCodegraphIndex(
      binary,
      tree,
      createCodegraphRunner(LOCAL_CODEGRAPH_DIR),
      LOCAL_CODEGRAPH_DIR,
    );

    same(
      calls(),
      [{ args: ["sync", "."], committedIndexThere: true }],
      "codegraph calls",
    );
    same(
      existsSync(join(tree, SERVER_CODEGRAPH_DIR, "committed.db")),
      true,
      "the user's .codegraph",
    );
  }));
