/** config.json can hold an API token, a GitHub key and the dashboard password
 * hash, so every write leaves it readable and writable by its owner only
 * (0600), whether the file is new or was wider before. Windows has no POSIX
 * modes. */
import { chmodSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { writeRepoConfig, writeUserConfig } from "./config.ts";
import { isolateTestFile } from "./testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "./testing/runtime.ts";

isolateTestFile();

/** A fresh config.json path for one test. Each cleanup is registered as soon
 * as its resource exists and runs on its own, so a failure in one never skips
 * the other. */
function configFile(t: TestContext): string {
  const dir = tempDirSync();
  t.after(() => removePath(dir, { recursive: true }));
  const original = getEnv("CM_CONFIG_PATH");
  t.after(() => {
    if (original === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", original);
  });
  const path = join(dir, "config.json");
  setEnv("CM_CONFIG_PATH", path);
  return path;
}

function assertOwnerOnly(path: string, after: string): void {
  const mode = statSync(path).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`config.json is ${mode.toString(8)} after ${after}`);
  }
}

test(
  "config.json is written with mode 0600, new or replacing a wider file",
  { skip: process.platform === "win32" },
  async (t) => {
    const path = configFile(t);
    await writeUserConfig({ token: "sk-test-token" });
    assertOwnerOnly(path, "the first write");

    chmodSync(path, 0o644);
    await writeUserConfig({ githubPat: "ghp_test" });
    assertOwnerOnly(path, "a user setting over a 0644 file");

    chmodSync(path, 0o666);
    await writeRepoConfig("o/r", { includeCodebase: true });
    assertOwnerOnly(path, "a repository setting over a 0666 file");
  },
);

test(
  "a repository setting written first over a 0644 config.json leaves it 0600",
  { skip: process.platform === "win32" },
  async (t) => {
    const path = configFile(t);
    writeFileSync(path, "{}\n", { mode: 0o644 });
    chmodSync(path, 0o644);
    await writeRepoConfig("o/r", { includeCodebase: true });
    assertOwnerOnly(path, "the first repository setting");
  },
);
