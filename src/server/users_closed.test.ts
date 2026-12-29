import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";

const root = isolateTestFile();

test("a Member's session ends when the module is closed, an admin's lasts", async () => {
  const previous = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  try {
    await openAppDb();
    const app = createApp({ password: "correct-horse" });
    const ask = async (token: string) =>
      (
        await app.fetch(
          new Request("http://localhost/api/repos", {
            headers: { authorization: `Bearer ${token}` },
          }),
        )
      ).status;
    // The users of a server that had the `rbac` module and lost it.
    const insert = getAppDb().prepare(
      `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, ?, ?)`,
    );
    insert.run("mia-dev", 0, "2027-01-01T00:00:00Z");
    insert.run("octo-owner", 1, "2027-01-01T00:00:00Z");
    const added = await createSession("mia-dev");
    const allowed = await createSession("octo-owner");
    assert.equal(await ask(added.token), 401);
    assert.equal(await ask(allowed.token), 200);
  } finally {
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
    await closeAppDb();
  }
});
