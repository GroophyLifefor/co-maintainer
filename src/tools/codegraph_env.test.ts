import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { codegraphEnv, runCommand } from "./codegraph.ts";
import { execCodegraph } from "./codegraph_exec.ts";

const SECRETS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "CM_WEBHOOK_SECRET",
  "DATABASE_URL",
];

test("codegraphEnv keeps only the listed names", () => {
  const source = {
    PATH: "/bin",
    HOME: "/home/a",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    DO_NOT_TRACK: "1",
    CODEGRAPH_NO_DAEMON: "1",
    CODEGRAPH_SOMETHING_ELSE: "1",
    SystemRoot: "C:\\Windows",
    ...Object.fromEntries(SECRETS.map((name) => [name, "secret"])),
  };
  assert.deepEqual(Object.keys(codegraphEnv(source, false)), [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "DO_NOT_TRACK",
    "CODEGRAPH_NO_DAEMON",
  ]);
});

test("codegraphEnv matches Windows names in any case", () => {
  const env = codegraphEnv(
    { Path: "C:\\bin", SYSTEMROOT: "C:\\Windows", Gh_Token: "secret" },
    true,
  );
  assert.deepEqual(Object.keys(env), ["Path", "SYSTEMROOT"]);
});

test("no token or key reaches a codegraph process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-cg-env-"));
  const saved = { ...process.env };
  try {
    const script = join(dir, "print.cjs");
    writeFileSync(script, "console.log(JSON.stringify(process.env));\n");
    const windows = process.platform === "win32";
    const binary = join(dir, windows ? "codegraph.cmd" : "codegraph");
    writeFileSync(
      binary,
      windows
        ? `@"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    );
    chmodSync(binary, 0o755);
    for (const name of SECRETS) process.env[name] = "secret";

    const outputs = [
      // A tool call with a time limit, indexing without one, and `--version`.
      await execCodegraph(binary, ["query", "x"], dir),
      await execCodegraph(binary, ["sync"], dir, { timeoutMs: null }),
      await runCommand(binary, ["--version"]),
    ];
    for (const output of outputs) {
      assert.equal(output.code, 0, output.stderr);
      const seen = JSON.parse(output.stdout) as Record<string, string>;
      assert.deepEqual(
        SECRETS.filter((name) => name in seen),
        [],
      );
      assert.ok(Object.keys(seen).some((name) => /^path$/i.test(name)));
    }
  } finally {
    for (const name of SECRETS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
