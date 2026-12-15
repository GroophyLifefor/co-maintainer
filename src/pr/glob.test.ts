/** `--exclude=GLOB` path globs: what they match, and what they refuse. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { globError, globToRegExp, matchingGlobs, splitGlobs } from "./glob.ts";
import { applyExclude, excludeGlobsFor, excludeLabel } from "./exclude.ts";

const matches = (glob: string, path: string) => globToRegExp(glob).test(path);

test("a leading ** directory matches at any depth, including none", () => {
  const glob = "**/drizzle/meta/*.json";
  assert.ok(matches(glob, "drizzle/meta/0001_snapshot.json"));
  assert.ok(matches(glob, "apps/api/drizzle/meta/0001_snapshot.json"));
  assert.ok(!matches(glob, "drizzle/meta/nested/0001.json"));
  assert.ok(!matches(glob, "drizzle/meta/0001_snapshot.sql"));
});

test("* stays inside one directory and ? is one character", () => {
  assert.ok(matches("src/*.ts", "src/app.ts"));
  assert.ok(!matches("src/*.ts", "src/deep/app.ts"));
  assert.ok(matches("src/a?.ts", "src/ab.ts"));
  assert.ok(!matches("src/a?.ts", "src/a/.ts"));
});

test("a trailing ** matches everything below, dots are literal", () => {
  assert.ok(matches("vendor/**", "vendor/lib/a.js"));
  assert.ok(!matches("a.b", "axb"));
  assert.ok(matches("./dist/**", "dist/x.js"));
});

test("unusable globs are refused with a reason", () => {
  assert.match(globError("") ?? "", /empty/);
  assert.match(globError("src/{a,b}.ts") ?? "", /not supported/);
  assert.match(globError("/etc/x") ?? "", /relative/);
  assert.equal(globError("**/drizzle/meta/*.json"), undefined);
});

test("a saved list splits on commas and matchingGlobs names the hit", () => {
  assert.deepEqual(splitGlobs(" a/*.json , ,b/** "), ["a/*.json", "b/**"]);
  assert.deepEqual(matchingGlobs("b/x/y", ["a/*.json", "b/**"]), ["b/**"]);
});

test("applyExclude drops glob matches and a rename's old path, and counts", () => {
  const files = [
    { filename: "src/app.ts" },
    { filename: "drizzle/meta/0001_snapshot.json" },
    { filename: "src/new.json", previous_filename: "gen/old.json" },
  ];
  const { kept, excluded } = applyExclude(files, undefined, () => {}, [
    "**/drizzle/meta/*.json",
    "gen/*.json",
  ]);
  assert.deepEqual(
    kept.map((file) => file.filename),
    ["src/app.ts"],
  );
  assert.equal(excluded, 2);
});

test("globs and the regex pattern work together, repeats are dropped", () => {
  const { excluded } = applyExclude(
    [
      { filename: "vendor/a.js" },
      { filename: "gen/b.json" },
      { filename: "c.ts" },
    ],
    "^vendor/",
    () => {},
    ["gen/*.json"],
  );
  assert.equal(excluded, 2);
  assert.deepEqual(excludeGlobsFor(["a", "b"], ["b", "c"]), ["a", "b", "c"]);
  assert.equal(
    excludeLabel("^vendor/", ["gen/*.json"]),
    "^vendor/, gen/*.json",
  );
  assert.equal(excludeLabel(undefined, []), "");
});
