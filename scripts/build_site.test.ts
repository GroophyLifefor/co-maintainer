/** The site build and the tokens copy: what the design audits rely on. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSite } from "./build_site.ts";
// @ts-expect-error a plain .mjs audit with no type declarations
import { tokenProblems } from "./ds/check-tokens.mjs";

const site = new URL("../site/", import.meta.url);

test("site/tokens.css starts with the sha256 of the rest of the file", () => {
  const text = readFileSync(new URL("tokens.css", site), "utf8");
  assert.deepEqual(tokenProblems(text), []);
  const [first, ...rest] = text.split("\n");
  const hash = createHash("sha256").update(rest.join("\n")).digest("hex");
  assert.match(first, new RegExp(`^/\\* source sha256: ${hash}\\b`));
});

test("an edited copy of the tokens is reported", () => {
  const text = readFileSync(new URL("tokens.css", site), "utf8");
  assert.equal(tokenProblems(text.replace("--bg:", "--bg-x:")).length, 1);
  assert.equal(tokenProblems("/* no hash here */\n:root {}").length, 1);
});

test("the build copies pages, tokens and fonts, and replaces the old output", () => {
  const out = mkdtempSync(join(tmpdir(), "site-build-"));
  try {
    const dest = pathToFileURL(`${out}/`);
    buildSite(dest);
    for (const f of [
      "ds.html",
      "tokens.css",
      "fonts.css",
      "fonts/geist-latin-400-normal.woff2",
    ])
      assert.ok(existsSync(join(out, f)), f);
    buildSite(dest);
    assert.ok(existsSync(join(out, "ds.html")));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
