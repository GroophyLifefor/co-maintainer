import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { test } from "node:test";
import { tempDirSync, removePath, writeTextFile } from "../testing/runtime.ts";
import { withFileLock } from "./file_lock.ts";

test("a holder leaves its stale lock to the waiter that is breaking it", async () => {
  const dir = tempDirSync();
  const file = `${dir}/config.json`;
  const lock = `${file}.lock`;
  try {
    await withFileLock(file, "busy", async () => {
      const old = new Date(Date.now() - 60_000);
      await utimes(lock, old, old);
      await writeTextFile(`${lock}.break`, "");
    });
    assert.ok(existsSync(lock), "removed beside the waiter breaking it");
  } finally {
    await removePath(dir, { recursive: true });
  }
});
