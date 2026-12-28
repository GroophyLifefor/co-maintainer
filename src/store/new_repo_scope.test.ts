/** A repository starts with the Smart review scope, and adding one that is
 * already stored leaves its own setting alone. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "./app_db.ts";
import {
  activateRepo,
  deactivateRepo,
  getRepo,
  registerCliRepo,
  updateRepoSettings,
} from "./repos.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

async function withDb(fn: () => void): Promise<void> {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    fn();
  } finally {
    // Each cleanup runs even when an earlier one fails.
    await closeAppDb().catch(() => {});
    try {
      if (original === undefined) deleteEnv("CM_APP_DB");
      else setEnv("CM_APP_DB", original);
    } finally {
      await removePath(dir, { recursive: true });
    }
  }
}

test("a repository starts with Smart, from an installation and from the CLI", () =>
  withDb(() => {
    activateRepo("acme/app", 9);
    registerCliRepo("acme/cli");

    assert.equal(getRepo("acme/app")?.review_scope, "smart");
    assert.equal(getRepo("acme/cli")?.review_scope, "smart");
  }));

test("adding a stored repository again keeps its review scope", () =>
  withDb(() => {
    activateRepo("acme/app", 9);
    updateRepoSettings("acme/app", { review_scope: "whole-pr" });
    deactivateRepo("acme/app");

    activateRepo("acme/app", 9);
    registerCliRepo("acme/app");

    assert.equal(getRepo("acme/app")?.review_scope, "whole-pr");
  }));
