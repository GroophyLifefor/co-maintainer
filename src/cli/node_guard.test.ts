/** The entry point stops with one clear line on Node older than 24, and runs
 * normally on Node 24 and newer. The Node version is faked with a preload
 * module so the test works on any Node that runs the suite. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const mainPath = fileURLToPath(new URL("../../main.ts", import.meta.url));

function runMain(fakeVersion: string) {
  const dir = mkdtempSync(join(tmpdir(), "node-guard-"));
  try {
    const preload = join(dir, "fake_version.mjs");
    writeFileSync(
      preload,
      `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(fakeVersion)} });\n`,
    );
    return spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, mainPath, "--version"],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
      },
    );
  } finally {
    // spawnSync has finished, so the preload is no longer needed.
    rmSync(dir, { recursive: true, force: true });
  }
}

test("main.ts exits 1 with a clear line on Node 22", () => {
  const result = runMain("22.23.5");
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr.trim(),
    "co-maintainer needs Node 24+, you have v22.23.5",
  );
  assert.equal(result.stdout, "");
});

test("main.ts exits 1 on Node 20", () => {
  const result = runMain("20.0.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs Node 24\+, you have v20\.0\.0/);
});

test("main.ts does not stop on Node 24", () => {
  const result = runMain("24.0.0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\d+\.\d+\.\d+/);
  assert.doesNotMatch(result.stderr, /needs Node/);
});
