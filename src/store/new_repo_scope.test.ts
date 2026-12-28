/** A repository starts with the Smart review scope, and adding one that is
 * already stored leaves its own setting alone. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "./app_db.ts";
import { migrations } from "./migrations.ts";
import {
  activateRepo,
  deactivateRepo,
  getRepo,
  registerCliRepo,
  updateRepoSettings,
} from "./repos.ts";
import { Database } from "./sqlite.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

/** `fn` gets the path `app.db` is read from; it opens the database itself
 * when it has to prepare the file first. */
async function withDb(
  fn: (path: string) => void | Promise<void>,
): Promise<void> {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await fn(`${dir}/app.db`);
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
  withDb(async () => {
    await openAppDb();
    activateRepo("acme/app", 9);
    registerCliRepo("acme/cli");

    assert.equal(getRepo("acme/app")?.review_scope, "smart");
    assert.equal(getRepo("acme/cli")?.review_scope, "smart");
  }));

test("upgrading keeps the review scope of every stored repository", () =>
  withDb(async (path) => {
    // A database from before this release: the rows that named no scope have
    // the old column default.
    const old = new Database(path);
    for (let index = 0; index < 10; index++) {
      for (const statement of migrations[index]) old.exec(statement);
    }
    old.exec("PRAGMA user_version = 10");
    const insert = `INSERT INTO repos (full_name, active, created_at`;
    const at = "'2026-09-01T00:00:00.000Z'";
    old.exec(`${insert}) VALUES ('acme/defaulted', 1, ${at})`);
    old.exec(
      `${insert}, review_scope) VALUES ('acme/incremental', 1, ${at}, 'incremental')`,
    );
    old.exec(
      `${insert}, review_scope) VALUES ('acme/smart', 1, ${at}, 'smart')`,
    );
    old.close();

    await openAppDb();

    assert.equal(getRepo("acme/defaulted")?.review_scope, "whole-pr");
    assert.equal(getRepo("acme/incremental")?.review_scope, "incremental");
    assert.equal(getRepo("acme/smart")?.review_scope, "smart");
  }));

test("adding a stored repository again keeps its review scope", () =>
  withDb(async () => {
    await openAppDb();
    activateRepo("acme/app", 9);
    updateRepoSettings("acme/app", { review_scope: "whole-pr" });
    deactivateRepo("acme/app");

    activateRepo("acme/app", 9);
    registerCliRepo("acme/app");

    assert.equal(getRepo("acme/app")?.review_scope, "whole-pr");
  }));
