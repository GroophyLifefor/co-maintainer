/** What the refresh timer relies on: every due link is refreshed without a
 * page being opened, and an error that says nothing about the link keeps it. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  currentLink,
  type RefreshResult,
  refreshDueLinks,
  saveLink,
} from "../../ee/rbac/github_link.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { tokenKey } from "../store/secret_key.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv } from "../testing/runtime.ts";

const root = isolateTestFile();

test("due links are refreshed, and a failed request keeps the link", async () => {
  setEnv("CM_APP_DB", join(root, "app.db"));
  await openAppDb();
  try {
    getAppDb()
      .prepare(`INSERT INTO users (id, created_at) VALUES (1, ?), (2, ?)`)
      .run("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const key = await tokenKey();
    const due = { accessToken: "a1", expiresIn: 60, refreshToken: "r-due" };
    saveLink(1, { id: 11, login: "due" }, due, key);
    const fresh = { ...due, expiresIn: 8 * 3600, refreshToken: "r-fresh" };
    saveLink(2, { id: 22, login: "fresh" }, fresh, key);

    const asked: string[] = [];
    const answer = (result: RefreshResult) => async (token: string) => {
      asked.push(token);
      return result;
    };
    await refreshDueLinks(key, answer({ kind: "failed" }));
    assert.deepEqual(asked, ["r-due"]);
    assert.equal((await currentLink(1, key, undefined)).state, "linked");

    await refreshDueLinks(key, answer({ kind: "rejected" }));
    assert.equal((await currentLink(1, key, undefined)).state, "expired");
    assert.equal((await currentLink(2, key, undefined)).state, "linked");
  } finally {
    await closeAppDb();
  }
});
