/** `admitAllowedLogin` makes the newly allowed GitHub login an admin while the
 * `rbac` module is open, and hands back a way to take that change back when
 * the setting itself cannot be saved. */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { writeUserConfig } from "../../src/config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../../src/store/app_db.ts";
import { isolateTestFile } from "../../src/testing/locations.ts";
import type { LicenseState } from "../license/state.ts";
import { activateRbac, admitAllowedLogin } from "./users.ts";

isolateTestFile();

const rbac: LicenseState = {
  status: "active",
  modules: ["rbac"],
  dryRun: false,
  notes: [],
  effectiveAt: 0,
};

function users(): string[] {
  const rows = getAppDb()
    .prepare("SELECT github_login, is_admin FROM users")
    .all() as { github_login: string | null; is_admin: number }[];
  return rows.map((row) => `${row.github_login ?? ""}:${row.is_admin}`).sort();
}

before(async () => {
  await openAppDb();
  await writeUserConfig({ githubOAuthAllowedUser: "alice" });
});
after(async () => {
  await closeAppDb();
});
beforeEach(async () => {
  getAppDb().exec("DELETE FROM users");
  await activateRbac(rbac);
});

test("undo removes an added admin and leaves the others", () => {
  const undo = admitAllowedLogin(rbac, " bob ");
  assert.deepEqual(users(), [":1", "alice:1", "bob:1"]);
  undo?.();
  assert.deepEqual(users(), [":1", "alice:1"]);
});

test("undo turns a promoted member back into a member", () => {
  getAppDb()
    .prepare(
      "INSERT INTO users (github_login, is_admin, created_at) VALUES ('bob', 0, '2026-12-26T00:00:00Z')",
    )
    .run();
  const undo = admitAllowedLogin(rbac, "bob");
  assert.deepEqual(users(), [":1", "alice:1", "bob:1"]);
  undo?.();
  assert.deepEqual(users(), [":1", "alice:1", "bob:0"]);
});

test("an admin already listed is left as it is, and undo keeps it", () => {
  const undo = admitAllowedLogin(rbac, "alice");
  undo?.();
  assert.deepEqual(users(), [":1", "alice:1"]);
});

test("on an empty table the password user and the new login are added, and undo empties it again", () => {
  getAppDb().exec("DELETE FROM users");
  const undo = admitAllowedLogin(rbac, "bob");
  assert.deepEqual(users(), [":1", "bob:1"]);
  undo?.();
  assert.deepEqual(users(), []);
});

test("without the rbac module nothing is written", () => {
  assert.equal(admitAllowedLogin(undefined, "bob"), undefined);
  assert.deepEqual(users(), [":1", "alice:1"]);
});
