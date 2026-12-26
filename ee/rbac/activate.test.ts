/** The model is active only with the `rbac` module.
 *
 * The interface these tests expect in `./users.ts`:
 *
 * - `activateRbac(state)` takes the license state. With the `rbac` module it
 *   makes the first admins, once. Without it nothing is written.
 * - `listUsers()` returns the rows of `users` as
 *   `{ id, githubId, githubLogin, isAdmin }`. The password sign-in has no
 *   GitHub account, so its `githubLogin` is empty. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { writeUserConfig } from "../../src/config.ts";
import {
  createSession,
  login,
  memoryPasswordStore,
  USERNAME,
  verifySession,
} from "../../src/server/auth.ts";
import { closeAppDb, openAppDb } from "../../src/store/app_db.ts";
import { isolateTestFile } from "../../src/testing/locations.ts";
import type { LicenseState } from "../license/state.ts";
import { activateRbac, listUsers } from "./users.ts";

isolateTestFile();

function state(modules: string[]): LicenseState {
  return {
    status: "active",
    modules,
    dryRun: false,
    notes: [],
    effectiveAt: 0,
  };
}

before(async () => {
  await openAppDb();
  await writeUserConfig({ githubOAuthAllowedUser: "octo-owner" });
});
after(async () => {
  await closeAppDb();
});

test("without the rbac module no user is made and the single sign-in works", async () => {
  await activateRbac(undefined);
  await activateRbac(state([]));
  await activateRbac(state(["sso"]));
  assert.deepEqual(await listUsers(), []);

  const session = await login(
    "correct-horse",
    memoryPasswordStore("correct-horse"),
    "127.0.0.1",
  );
  assert.ok(session);
  assert.deepEqual(await verifySession(session.token), { username: USERNAME });
  const github = await createSession("octo-owner");
  assert.deepEqual(await verifySession(github.token), {
    username: "octo-owner",
  });
});

test("on activation the password identity and the allowed GitHub account become admins, once", async () => {
  await activateRbac(state(["rbac"]));
  await activateRbac(state(["rbac"]));
  const users = await listUsers();
  assert.equal(users.length, 2);
  assert.ok(users.every((user) => Boolean(user.isAdmin)));
  assert.deepEqual(users.map((user) => user.githubLogin || "").sort(), [
    "",
    "octo-owner",
  ]);
});
