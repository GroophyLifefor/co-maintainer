/** The ee manifest CI check must fail, not pass, when the manifest is
 * missing or empty. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_FILE } from "../ee/license/ee_check.ts";
import { tempDirSync } from "../src/testing/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "ee_ci_check.ts");
const run = (dir: string) =>
  spawnSync(process.execPath, [script, dir], { encoding: "utf8" });

test("an empty manifest fails the check", () => {
  const dir = tempDirSync({ prefix: "ee-ci-empty-" });
  writeFileSync(join(dir, MANIFEST_FILE), "");
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL manifest-verifies: .* is empty/);
});

test("a missing manifest fails the check", () => {
  const r = run(tempDirSync({ prefix: "ee-ci-missing-" }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not found/);
});
