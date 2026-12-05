import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const eeDir = join(root, "ee");

// Whitespace and comments may sit between a keyword and its opening paren.
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*`;

// from "x", import "x", export ... from "x", import("x"), require("x")
const SPECIFIER = new RegExp(
  String.raw`(?:\bfrom${GAP}|\bimport${GAP}(?:\(${GAP})?|\brequire${GAP}\(${GAP})(["'])([^"'\n]+)\1`,
  "g",
);

// import() or require() with anything but a plain string literal cannot be
// checked, so it fails closed.
// A literal followed by anything but a closing paren or comma (a concatenation
// such as "./" + name) also fails closed.
const NON_LITERAL = new RegExp(
  String.raw`(?:\bimport|\brequire)${GAP}\((?!${GAP}(["'])[^"'\n]*\1${GAP}[,)])`,
  "g",
);

export function specifiersOf(source: string): string[] {
  const literal = [...source.matchAll(SPECIFIER)].map((m) => m[2]);
  const dynamic = [...source.matchAll(NON_LITERAL)].map(() => "<non-literal>");
  return [...literal, ...dynamic];
}

// Returns the specifiers of one file under ee/ that leave ee/. A relative
// path must resolve inside ee/. A bare name must be a Node built-in.
export function escapes(file: string, source: string): string[] {
  const bad: string[] = [];
  for (const spec of specifiersOf(source)) {
    // JavaScript decodes escapes (\x2e) in a specifier, so a path with one
    // cannot be judged by its spelling and fails closed.
    if (spec.includes("\\")) {
      bad.push(spec);
    } else if (spec.startsWith(".")) {
      const target = resolve(dirname(file), spec);
      const rel = relative(eeDir, target);
      if (rel.startsWith("..") || rel.split(sep)[0] === "..") bad.push(spec);
    } else if (!spec.startsWith("node:")) {
      bad.push(spec);
    }
  }
  return bad;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("ee/ imports nothing outside ee/", () => {
  const files = sourceFiles(eeDir);
  assert.ok(files.length > 0, "found no source files under ee/");
  const leaks = files.flatMap((file) =>
    escapes(file, readFileSync(file, "utf8")).map(
      (spec) => `${relative(root, file)} imports ${spec}`,
    ),
  );
  assert.deepEqual(leaks, []);
});

test("the boundary check catches a leak", () => {
  const file = join(eeDir, "license", "x.ts");
  assert.deepEqual(escapes(file, 'import a from "../../src/config.ts"'), [
    "../../src/config.ts",
  ]);
  assert.deepEqual(escapes(file, 'import("undici")'), ["undici"]);
  assert.deepEqual(escapes(file, 'export * from "../sso/a.ts"'), []);
  assert.deepEqual(escapes(file, 'import { x } from "node:fs"'), []);
  assert.deepEqual(escapes(file, "await import(name)"), ["<non-literal>"]);
  assert.deepEqual(escapes(file, "require(`./${n}`)"), ["<non-literal>"]);
  assert.deepEqual(escapes(file, 'import("./a.ts" + name)'), ["<non-literal>"]);
  assert.deepEqual(escapes(file, 'import( "./a.ts" )'), []);
  assert.deepEqual(
    escapes(file, 'await import /* c */ ("../../src/config.ts")'),
    ["../../src/config.ts"],
  );
  assert.deepEqual(escapes(file, "await import // c\n (name)"), [
    "<non-literal>",
  ]);
  assert.deepEqual(
    escapes(file, 'import("./\\x2e\\x2e/\\x2e\\x2e/src/a.ts")'),
    ["./\\x2e\\x2e/\\x2e\\x2e/src/a.ts"],
  );
});
