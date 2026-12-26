import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv } from "../testing/runtime.ts";

const root = isolateTestFile();

test("a session only the list of users allowed ends when the module is closed", async () => {
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  await openAppDb();
  try {
    const app = createApp({ password: "correct-horse" });
    const ask = async (token: string) =>
      (
        await app.fetch(
          new Request("http://localhost/api/repos", {
            headers: { authorization: `Bearer ${token}` },
          }),
        )
      ).status;
    const added = await createSession("mia-dev", true);
    const allowed = await createSession("octo-owner");
    assert.equal(await ask(added.token), 401);
    assert.equal(await ask(allowed.token), 200);
  } finally {
    await closeAppDb();
  }
});
