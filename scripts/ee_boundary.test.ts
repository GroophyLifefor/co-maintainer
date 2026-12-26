import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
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

// Built-ins that can load code from any path (createRequire, register). The
// literal-specifier scan cannot see what they load, so they fail closed.
const LOADER_BUILTINS = new Set(["node:module"]);

const realEeDir = realpathSync(eeDir);

// Follows symlinks on the part of the path that exists, so a link under ee/
// that points outside it is judged by where it really leads.
function realTarget(target: string): string {
  let existing = target;
  const rest: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...rest);
}

function isPgLoader(file: string): boolean {
  return relative(root, file).split(sep).join("/") === "ee/postgres/load_pg.ts";
}

export function specifiersOf(source: string): string[] {
  const literal = [...source.matchAll(SPECIFIER)].map((m) => m[2]);
  const dynamic = [...source.matchAll(NON_LITERAL)].map(() => "<non-literal>");
  return [...literal, ...dynamic];
}

// Returns the specifiers of one file under ee/ that leave ee/. A relative
// path must resolve inside ee/. A bare name must be a Node built-in.
export function escapes(file: string, source: string): string[] {
  const bad: string[] = [];
  // process.getBuiltinModule("module") reaches the loader without a specifier.
  if (/\bgetBuiltinModule\b/.test(source)) bad.push("<getBuiltinModule>");
  for (const spec of specifiersOf(source)) {
    // JavaScript decodes escapes (\x2e) in a specifier, so a path with one
    // cannot be judged by its spelling and fails closed.
    // Node's ESM resolver decodes percent-encoded dot segments (%2e%2e), so
    // those fail closed too.
    if (spec.includes("\\") || spec.includes("%")) {
      bad.push(spec);
    } else if (spec.startsWith(".")) {
      const target = realTarget(resolve(dirname(file), spec));
      const rel = relative(realEeDir, target);
      // On Windows a target on another drive comes back as an absolute path.
      if (isAbsolute(rel) || rel.split(sep)[0] === "..") bad.push(spec);
    } else if (spec === "pg" && isPgLoader(file)) {
      // The optional peer is loaded by one file only, see load_pg.ts.
    } else if (!spec.startsWith("node:") || LOADER_BUILTINS.has(spec)) {
      bad.push(spec);
    }
  }
  return bad;
}

// A test file never ships (tsconfig.build.json leaves ee/**/*.test.ts out),
// and a test of how the product drives a module has to open the product's
// own database and sign-in. Only shipped code is held to the boundary.
export function isTestFile(name: string): boolean {
  return /\.test\.(ts|mts|js|mjs)$/.test(name);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (isTestFile(entry.name)) continue;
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
  assert.deepEqual(escapes(file, 'import("pg")'), ["pg"]);
  assert.deepEqual(
    escapes(join(eeDir, "postgres", "load_pg.ts"), 'import("pg")'),
    [],
  );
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

test("only a test file is left out of the boundary", () => {
  assert.equal(isTestFile("users.test.ts"), true);
  assert.equal(isTestFile("users.test.mjs"), true);
  assert.equal(isTestFile("users.ts"), false);
  assert.equal(isTestFile("test.ts"), false);
  assert.equal(isTestFile("users.testing.ts"), false);
});

test("a symlink under ee/ that leads outside is a leak", () => {
  const outside = mkdtempSync(join(tmpdir(), "ee-outside-"));
  const link = join(eeDir, `.boundary-link-${process.pid}`);
  try {
    symlinkSync(outside, link, "dir");
    const file = join(eeDir, "license", "x.ts");
    const spec = `../${basename(link)}/a.ts`;
    assert.deepEqual(escapes(file, `import a from "${spec}"`), [spec]);
  } finally {
    rmSync(link, { force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("percent-encoded dots and getBuiltinModule are leaks", () => {
  const file = join(eeDir, "license", "x.ts");
  assert.deepEqual(escapes(file, 'import("./%2e%2e/%2e%2e/src/config.ts")'), [
    "./%2e%2e/%2e%2e/src/config.ts",
  ]);
  assert.deepEqual(
    escapes(file, 'process.getBuiltinModule("module").createRequire(x)'),
    ["<getBuiltinModule>"],
  );
});

test("a loader built-in is a leak", () => {
  const file = join(eeDir, "license", "x.ts");
  assert.deepEqual(
    escapes(file, 'import { createRequire } from "node:module"'),
    ["node:module"],
  );
});
