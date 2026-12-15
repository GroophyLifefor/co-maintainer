/** `set --repo --review-exclude-glob` stores the saved glob list a review of
 * the repository leaves out of the diff. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "../../config.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../../testing/runtime.ts";
import { runSet } from "./set.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

async function withConfig(fn: () => Promise<void>): Promise<void> {
  const original = getEnv("CM_CONFIG_PATH");
  const dir = tempDirSync();
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  try {
    await fn();
  } finally {
    if (original === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", original);
    await removePath(dir, { recursive: true }).catch(() => {});
  }
}

const stored = () => readConfig().repos?.["acme/widgets"]?.reviewExcludeGlobs;

test("a comma list is stored, blank and --unset clear it", async () => {
  await withConfig(async () => {
    await runSet([
      "--repo=acme/widgets",
      "--review-exclude-glob=**/drizzle/meta/*.json, dist/**",
    ]);
    assert.deepEqual(stored(), ["**/drizzle/meta/*.json", "dist/**"]);
    await runSet(["--repo=acme/widgets", "--review-exclude-glob="]);
    assert.equal(stored(), undefined);
    await runSet(["--repo=acme/widgets", "--review-exclude-glob=a/*.json"]);
    await runSet(["--repo=acme/widgets", "--unset=review-exclude-glob"]);
    assert.equal(stored(), undefined);
  });
});

test("a glob with braces is refused and nothing is stored", async () => {
  await withConfig(async () => {
    await assert.rejects(
      runSet(["--repo=acme/widgets", "--review-exclude-glob=src/{a,b}.ts"]),
    );
    assert.equal(stored(), undefined);
  });
});
