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
import { ensureCodegraphIndex } from "./codegraph_tools.ts";
import {
  createCodegraphRunner,
  SERVER_CODEGRAPH_DIR,
} from "../tools/codegraph_exec.ts";
import { withLogSink } from "../util/log.ts";

const NOTICE = "the repository commits .codegraph, building a new index";

/** A stand-in codegraph binary that records the subcommand it ran. */
function fakeCodegraph(root: string): {
  binary: string;
  calls: () => string[];
} {
  const script = join(root, "fake.cjs");
  const record = join(root, "calls.txt");
  writeFileSync(
    script,
    `const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(record)}, args[0] + "\\n")
if (args[0] === "init") fs.mkdirSync(process.env.CODEGRAPH_DIR, { recursive: true })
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
      existsSync(record) ? readFileSync(record, "utf8").trim().split("\n") : [],
  };
}

test("a server review rebuilds the index when the repository commits it in other letter case", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-cg-case-"));
  try {
    const { binary, calls } = fakeCodegraph(root);
    const tree = join(root, "tree");
    mkdirSync(tree);
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: tree, stdio: "pipe" },
      );
    git("init", "-q");
    const upper = SERVER_CODEGRAPH_DIR.replace("codegraph", "CodeGraph");
    mkdirSync(join(tree, upper), { recursive: true });
    writeFileSync(join(tree, upper, "codegraph.db"), "the author's index\n");
    git("add", "-f", `${upper}/codegraph.db`);
    git("commit", "-q", "-m", "first");
    // On a case-insensitive disk the committed folder answers to the
    // lowercase name. On a case-sensitive one, a copy stands in for it.
    const lower = join(tree, SERVER_CODEGRAPH_DIR);
    mkdirSync(lower, { recursive: true });
    writeFileSync(join(lower, "codegraph.db"), "the author's index\n");

    const logs: string[] = [];
    await withLogSink(
      (_phase, message) => logs.push(message),
      () =>
        ensureCodegraphIndex(
          binary,
          tree,
          createCodegraphRunner(SERVER_CODEGRAPH_DIR),
        ),
    );

    const got = JSON.stringify(calls());
    if (got !== JSON.stringify(["init"])) {
      throw new Error(`codegraph calls: got ${got}, want ["init"]`);
    }
    const notices = logs.filter((line) => line === NOTICE).length;
    if (notices !== 1) throw new Error(`notice lines: got ${notices}, want 1`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
