/** `search-non-code` spawns git without a shell, so its pattern may carry
 * `| ^ < > & %`. Its path, and every codegraph argument, stay guarded. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  type GrepRun,
  searchNonCode,
  type SearchOptions,
} from "./search_non_code.ts";
import { codegraphTools } from "../pr/codegraph_tools.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cm-search-pattern-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  return dir;
}

const OPTIONS: SearchOptions = { maxContextLines: 3, instructions: null };

/** A git run that records its arguments and finds nothing. */
function recording(): { run: GrepRun; calls: string[][] } {
  const calls: string[][] = [];
  const run: GrepRun = (args) => {
    calls.push(args);
    return Promise.resolve({
      code: 1,
      stdout: "",
      stderr: "",
      timedOut: false,
    });
  };
  return { run, calls };
}

test("a regex with alternation or an anchor finds the matching lines", async () => {
  const dir = repo({
    "docs/a.md": "run it with node\nrun it with deno\nrun it with bun\n",
    "deploy/Dockerfile": "FROM alpine\n# built FROM source\n",
  });
  assert.equal(
    await searchNonCode(dir, { pattern: "(node|deno)", regex: true }, OPTIONS),
    [
      "docs/a.md:1: run it with node",
      "docs/a.md:2: run it with deno",
      "2 matches in 1 file",
    ].join("\n"),
  );
  assert.equal(
    await searchNonCode(dir, { pattern: "^FROM", regex: true }, OPTIONS),
    "deploy/Dockerfile:1: FROM alpine\n1 match in 1 file",
  );
});

test("a literal pattern with shell metacharacters finds the literal text", async () => {
  const lines = [
    "if a<b then",
    "if a>b then",
    "covered 100% of it",
    "salt a&b pepper",
    "node|deno",
    "x^FROM",
  ];
  const dir = repo({ "docs/a.md": `${lines.join("\n")}\nnode deno ab 100\n` });
  const cases: [string, number][] = [
    ["a<b", 1],
    ["a>b", 2],
    ["100%", 3],
    ["a&b", 4],
    ["node|deno", 5],
    ["^FROM", 6],
  ];
  for (const [pattern, line] of cases) {
    assert.equal(
      await searchNonCode(dir, { pattern }, OPTIONS),
      `docs/a.md:${line}: ${lines[line - 1]}\n1 match in 1 file`,
      pattern,
    );
  }
});

test("the pattern reaches git grep unchanged, literal or regex", async () => {
  const pattern = "(node|deno) ^FROM a<b a>b 100% %PATH% a&b";
  for (const regex of [false, true]) {
    const { run, calls } = recording();
    await searchNonCode(".", { pattern, regex }, { ...OPTIONS, run });
    assert.equal(calls.length, 1);
    const args = calls[0] ?? [];
    assert.equal(args[args.indexOf("-e") + 1], pattern);
  }
});

test("an accepted pattern does not loosen the path or line break guards", async () => {
  const { run, calls } = recording();
  // The pattern itself is accepted and searched.
  await searchNonCode(".", { pattern: "a|b" }, { ...OPTIONS, run });
  assert.equal(calls.length, 1);
  for (const path of [
    "docs|x",
    "docs&x",
    "docs<x",
    "docs>x",
    "docs^x",
    "docs%x",
    "docs\nx",
    "..",
    "../x",
    "docs/../../x",
    "/etc",
    "-x",
  ]) {
    assert.match(
      await searchNonCode(".", { pattern: "a|b", path }, { ...OPTIONS, run }),
      /^Tool error: /,
      path,
    );
  }
  for (const pattern of ["a\nb", "a|b\r", "a\r\nb"]) {
    assert.match(
      await searchNonCode(".", { pattern }, { ...OPTIONS, run }),
      /^Tool error: /,
      JSON.stringify(pattern),
    );
  }
  assert.equal(calls.length, 1);

  // Codegraph tools keep the guard on their arguments.
  let spawned = 0;
  const tools = codegraphTools("codegraph", "/wt", () => {
    spawned++;
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  });
  const query = tools.find((tool) => tool.name === "codegraph-query");
  assert.ok(query);
  for (const args of [
    { search: "a|b" },
    { search: "^a" },
    { search: "a", kind: "x|y" },
  ]) {
    assert.match(String(await query.run(args)), /^Tool error: /);
  }
  assert.equal(spawned, 0);
});
