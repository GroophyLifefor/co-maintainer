/** `set --review-metadata` refuses a value that is not a choice, blank
 * included. */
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

test("a blank value is refused and no other setting of the command is stored", async () => {
  const original = getEnv("CM_CONFIG_PATH");
  const dir = tempDirSync();
  try {
    setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
    await assert.rejects(
      runSet(["--review-metadata=", "--review-blocking=severity"]),
    );
    assert.equal(readConfig().reviewBlocking, undefined);
  } finally {
    try {
      if (original === undefined) deleteEnv("CM_CONFIG_PATH");
      else setEnv("CM_CONFIG_PATH", original);
    } finally {
      await removePath(dir, { recursive: true }).catch(() => {});
    }
  }
});
