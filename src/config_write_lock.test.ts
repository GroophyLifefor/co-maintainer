/** Writes to config.json take an exclusive lock for their read, change and
 * write, so two processes saving at the same time keep both changes. The lock
 * is the file `<config path>.lock`, and its age is its modification time. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { test } from "node:test";
import {
  readConfig,
  removeAllRepoConfig,
  removeRepoConfig,
  writeRepoConfig,
  writeUserConfig,
} from "./config.ts";
import { isolateTestFile } from "./testing/locations.ts";
import {
  Command,
  deleteEnv,
  envToObject,
  getEnv,
  readDir,
  readTextFile,
  removePath,
  runtimeExecPath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "./testing/runtime.ts";

isolateTestFile();

const LOCKED_MESSAGE =
  "The config file is locked by another co-maintainer process. Try again.";

type Paths = { dir: string; config: string; lock: string };

async function withConfig(fn: (paths: Paths) => Promise<void>): Promise<void> {
  const original = getEnv("CM_CONFIG_PATH");
  const dir = tempDirSync();
  const config = `${dir}/config.json`;
  setEnv("CM_CONFIG_PATH", config);
  try {
    await fn({ dir, config, lock: `${config}.lock` });
  } finally {
    if (original === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", original);
    await removePath(dir, { recursive: true }).catch(() => {});
  }
}

/** Runs `code` as an ES module in a node process of its own, with the product's
 * config module loaded as `config`, and returns what it printed. */
async function inOtherProcess(code: string): Promise<string> {
  const module = JSON.stringify(new URL("./config.ts", import.meta.url).href);
  const output = await new Command(runtimeExecPath(), {
    args: [
      "--input-type=module",
      "-e",
      `const config = await import(${module})\n${code}`,
    ],
    env: envToObject(),
    timeoutMs: 120_000,
  }).output();
  const text = new TextDecoder();
  assert.equal(output.code, 0, text.decode(output.stderr));
  return text.decode(output.stdout).trim();
}

async function fileNames(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of readDir(dir)) names.push(entry.name);
  return names.sort();
}

test("two processes writing different keys at once lose no write", async () => {
  await withConfig(async ({ dir }) => {
    // A config of some size keeps the read and the write far enough apart for
    // the two processes to overlap on every run.
    const repos = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`acme/repo-${i}`, {}]),
    );
    await writeUserConfig({ repos });

    // Each process is the only writer of its key, so what it wrote last must
    // be in the file right after each of its writes.
    const writer = (key: string, other: string) =>
      inOtherProcess(`
        const { existsSync, writeFileSync } = await import("node:fs")
        writeFileSync(${JSON.stringify(dir)} + "/ready-${key}", "")
        while (!existsSync(${JSON.stringify(dir)} + "/ready-${other}")) {
          await new Promise((done) => setTimeout(done, 1))
        }
        let lost = 0
        for (const i of Array.from({ length: 50 }, (_, n) => n + 1)) {
          await config.writeUserConfig({ ${key}: "${key}-" + i })
          if (config.readConfig().${key} !== "${key}-" + i) lost++
        }
        console.log(lost)
      `);

    const [lowLost, highLost] = await Promise.all([
      writer("lowModel", "highModel"),
      writer("highModel", "lowModel"),
    ]);

    assert.deepEqual(
      { lowLost, highLost },
      { lowLost: "0", highLost: "0" },
      "writes were overwritten by the other process",
    );
    const saved = readConfig();
    assert.equal(saved.lowModel, "lowModel-50");
    assert.equal(saved.highModel, "highModel-50");
    assert.equal(Object.keys(saved.repos ?? {}).length, 300);
  });
});

test("a lock held longer than the wait fails the write and changes nothing", async () => {
  await withConfig(async ({ config, lock }) => {
    await writeUserConfig({ lowModel: "before" });
    const before = await readTextFile(config);
    await writeTextFile(lock, "");

    const result = JSON.parse(
      await inOtherProcess(`
        const started = Date.now()
        let message = null
        try {
          await config.writeUserConfig({ lowModel: "after" })
        } catch (error) {
          message = error.message
        }
        console.log(JSON.stringify({ message, waited: Date.now() - started }))
      `),
    ) as { message: string | null; waited: number };

    assert.equal(result.message, LOCKED_MESSAGE);
    assert.ok(result.waited >= 4_000, `gave up after ${result.waited} ms`);
    assert.ok(result.waited < 15_000, `waited ${result.waited} ms`);
    assert.equal(await readTextFile(config), before);
    assert.ok(existsSync(lock), "the other process's lock was removed");
  });
});

test("repository settings writes respect a held lock too", async () => {
  await withConfig(async ({ config, lock }) => {
    await writeRepoConfig("acme/widgets", { maxCommits: 5 });
    const before = await readTextFile(config);
    await writeTextFile(lock, "");

    const results = await Promise.allSettled([
      writeRepoConfig("acme/widgets", { maxCommits: 9 }),
      removeRepoConfig("acme/widgets"),
      removeAllRepoConfig(),
    ]);

    assert.deepEqual(
      results.map((result) =>
        result.status === "rejected"
          ? (result.reason as Error).message
          : "written",
      ),
      [LOCKED_MESSAGE, LOCKED_MESSAGE, LOCKED_MESSAGE],
    );
    assert.equal(await readTextFile(config), before);
  });
});

test("a lock older than 30 seconds is removed and the write goes through", async () => {
  await withConfig(async ({ dir, lock }) => {
    await writeTextFile(lock, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);

    await writeUserConfig({ lowModel: "after" });

    assert.equal(readConfig().lowModel, "after");
    assert.deepEqual(await fileNames(dir), ["config.json"]);
  });
});

test("a write that throws midway releases the lock", async () => {
  await withConfig(async ({ dir, config, lock }) => {
    await writeUserConfig({ lowModel: "before" });
    const before = await readTextFile(config);
    let lockedDuringWrite = false;
    // Serialising the merged config calls this, in the middle of the write.
    const failing = {
      toJSON(): never {
        lockedDuringWrite = existsSync(lock);
        throw new Error("boom midway");
      },
    };

    await assert.rejects(
      writeUserConfig({ defaults: failing as never }),
      /boom midway/,
    );

    assert.ok(lockedDuringWrite, "no lock file was held during the write");
    assert.deepEqual(await fileNames(dir), ["config.json"]);
    assert.equal(await readTextFile(config), before);
    await writeUserConfig({ lowModel: "after" });
    assert.equal(readConfig().lowModel, "after");
  });
});

test("the first write creates the config directory under the lock", async () => {
  await withConfig(async ({ dir }) => {
    const nested = `${dir}/not-yet/config.json`;
    setEnv("CM_CONFIG_PATH", nested);

    await writeUserConfig({ lowModel: "first" });

    assert.equal(readConfig().lowModel, "first");
    assert.deepEqual(await fileNames(`${dir}/not-yet`), ["config.json"]);
  });
});
