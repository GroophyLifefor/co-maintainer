/** With roles off, a password user who is no admin is refused, and only a
 * `co-maintainer login-link` sign-in lets the password back in. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, type App } from "./app.ts";
import { createLoginLink } from "./auth.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";

const root = isolateTestFile();
const PASSWORD = "correct-horse";
const ORIGIN = "http://localhost";
const REFUSED = "Roles need an Enterprise license. Ask an admin.";

function post(app: App, path: string, body: string, type: string) {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "content-type": type,
        "x-requested-with": "co-maintainer",
      },
      body,
    }),
  );
}

const apiLogin = (app: App) =>
  post(
    app,
    "/api/login",
    JSON.stringify({ password: PASSWORD }),
    "application/json",
  );

const formLogin = (app: App) =>
  post(
    app,
    "/login",
    `password=${PASSWORD}`,
    "application/x-www-form-urlencoded",
  );

const cookieOf = (response: Response) =>
  // punctuation: code, the first part of Set-Cookie is the pair
  response.headers.getSetCookie()[0]!.split(";")[0]!;

const status = async (app: App, cookie: string) =>
  (await app.fetch(new Request(`${ORIGIN}/api/repos`, { headers: { cookie } })))
    .status;

/** A server with the users of a lost module: it has no license now. */
async function withRolesOff(
  change: string,
  fn: (app: App) => Promise<void>,
): Promise<void> {
  const previous = getEnv("CM_APP_DB");
  const dir = mkdtempSync(join(root, "db-"));
  setEnv("CM_APP_DB", join(dir, "app.db"));
  try {
    await openAppDb();
    const db = getAppDb();
    db.exec(
      `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (NULL, NULL, 1, '2027-01-01T00:00:00Z'), (7, 'ada-admin', 1, '2027-01-01T00:00:00Z')`,
    );
    const app = createApp({ password: PASSWORD });
    const before = cookieOf(await apiLogin(app));
    assert.equal(await status(app, before), 200, "an admin's password");
    db.exec(change);
    assert.equal(await status(app, before), 401, "the old session ends");
    await fn(app);
  } finally {
    try {
      await closeAppDb();
    } finally {
      if (previous === undefined) deleteEnv("CM_APP_DB");
      else setEnv("CM_APP_DB", previous);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

for (const [name, change] of [
  ["made a Member", `UPDATE users SET is_admin = 0 WHERE github_id IS NULL`],
  ["removed", `DELETE FROM users WHERE github_id IS NULL`],
] as const) {
  test(`a password user ${name} is refused until a login link`, async () => {
    await withRolesOff(change, async (app) => {
      for (const attempt of [apiLogin, formLogin]) {
        const answer = await attempt(app);
        assert.equal(answer.status, 403);
        assert.ok((await answer.text()).includes(REFUSED));
        assert.equal(answer.headers.getSetCookie().length, 0);
      }
      const token = await createLoginLink("localhost");
      const linked = await post(
        app,
        "/login/link",
        `token=${token}`,
        "application/x-www-form-urlencoded",
      );
      assert.equal(linked.status, 303);
      assert.equal(await status(app, cookieOf(linked)), 200);
      assert.equal((await apiLogin(app)).status, 200);
    });
  });
}
