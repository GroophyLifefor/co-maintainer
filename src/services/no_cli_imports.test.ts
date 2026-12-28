import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Library code does not import from the CLI (CONTRIBUTING.md, "Layer rules").
// This test keeps that true for src/services: what both sides need lives in a
// library folder such as src/review.

const servicesDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(servicesDir, "..");
const cliDir = join(srcDir, "cli");

// Whitespace and comments may sit between a keyword and its specifier.
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*`;

// from "x", import "x", export ... from "x", import("x"), require("x"), with
// any of the three quotes. A template literal counts by its static head, the
// text before its first interpolation: `../cli/${name ?? "x"}.ts` resolves into
// src/cli whatever the interpolation holds. A template that starts with an
// interpolation has no static head and cannot be resolved here.
const SPECIFIER = new RegExp(
  String.raw`(?:\bfrom${GAP}|\bimport${GAP}(?:\(${GAP})?|\brequire${GAP}\(${GAP})(?:"([^"\n]+)"|'([^'\n]+)'|\x60([^\x60$\n]*)(?:\$\{|\x60))`,
  "g",
);

const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const TEST = /\.test\.(?:[cm]?[jt]s|tsx|jsx)$/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (SOURCE.test(entry.name) && !TEST.test(entry.name)) out.push(path);
  }
  return out;
}

/** The specifiers in `source` that resolve into src/cli from `file`. */
function cliImports(file: string, source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(SPECIFIER)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (!spec.startsWith(".")) continue;
    const target = resolve(dirname(file), spec);
    const rel = relative(cliDir, target);
    if (rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep))) {
      found.push(spec);
    }
  }
  return found;
}

test("no non-test file under src/services imports from src/cli", () => {
  const files = sourceFiles(servicesDir);
  assert.ok(files.length > 0, "no files found under src/services");
  const bad: string[] = [];
  for (const file of files) {
    for (const spec of cliImports(file, readFileSync(file, "utf8"))) {
      bad.push(`${relative(srcDir, file)} imports ${spec}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("cliImports finds static, re-export and dynamic imports of src/cli", () => {
  const file = join(servicesDir, "example.ts");
  const source = [
    'import { a } from "../cli/a.ts"',
    'export { b } from "../cli/sub/b.ts"',
    'const c = await import("../cli/c.ts")',
    "const g = await import(`../cli/g.ts`)",
    "const h = require(`../cli/${name}.ts`)",
    'const i = await import(`../cli/${name ?? "review_result"}.ts`)',
    "const j = await import(`${base}/cli/j.ts`)",
    'import "../cli"',
    'import { d } from "../review/d.ts"',
    'import { e } from "./e.ts"',
    'import { f } from "node:fs"',
  ].join("\n");
  assert.deepEqual(cliImports(file, source), [
    "../cli/a.ts",
    "../cli/sub/b.ts",
    "../cli/c.ts",
    "../cli/g.ts",
    "../cli/",
    "../cli/",
    "../cli",
  ]);
});
