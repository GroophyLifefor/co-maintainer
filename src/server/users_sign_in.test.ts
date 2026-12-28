/** Whatever an admin changes, at least one admin must stay able to sign in
 * with a method the server accepts. The GitHub account `octo-owner` and the
 * password sign-in are both admins at the start. */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, type App } from "./app.ts";
import { createLoginLink, createSession, type AuthMethods } from "./auth.ts";
import type { AuthOverrides } from "./live_auth.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

const root = isolateTestFile();

const DAY = 86_400_000;
const PASSWORD = "correct-horse";
const LAST_ADMIN = "At least one admin is needed.";
const NO_SIGN_IN = "At least one admin who can sign in is needed.";

type Ask = (
  method: string,
  path: string,
  body?: unknown,
  token?: string,
) => Promise<{ status: number; text: string }>;

/** A server with the `rbac` module, asked by the password admin. */
async function withServer(
  options: { auth?: AuthMethods; authOverrides?: AuthOverrides },
  fn: (
    ask: Ask,
    ids: { password: number; owner: number },
    app: App,
  ) => Promise<void>,
): Promise<void> {
  const previous = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  try {
    await openAppDb();
    await writeUserConfig({
      auth: "pat",
      githubPat: "server-token",
      githubAuthEnabled: true,
      passwordAuthDisabled: false,
      githubOAuthClientId: "client-id",
      githubOAuthClientSecret: "client-secret",
      githubOAuthAllowedUser: "octo-owner",
    });
    const signer = makeTestSigner();
    const app: App = createApp({
      password: PASSWORD,
      licenseKeys: signer.keys,
      ...options,
    });
    let cookie = "";
    const ask: Ask = async (method, path, body, token) => {
      const response = await app.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "x-requested-with": "co-maintainer",
            ...(token ? { authorization: `Bearer ${token}` } : { cookie }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      // punctuation: code, the first part of Set-Cookie is the pair
      cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? cookie;
      return { status: response.status, text: await response.text() };
    };
    const signedIn = await ask("POST", "/api/login", { password: PASSWORD });
    assert.equal(signedIn.status, 200, signedIn.text);
    const now = Date.now();
    const loaded = await ask("POST", "/api/license", {
      text: signer.sign({
        install_id: readInstallId(getAppDb()),
        modules: ["rbac"],
        issued_at: iso(now - DAY),
        not_before: iso(now - DAY),
        expires_at: iso(now + 200 * DAY),
      }),
    });
    assert.equal(loaded.status, 200, loaded.text);
    const rows = getAppDb()
      .prepare(`SELECT id, github_login FROM users ORDER BY id`)
      .all() as { id: number; github_login: string | null }[];
    await fn(
      ask,
      {
        password: rows.find((row) => row.github_login === null)!.id,
        owner: rows.find((row) => row.github_login === "octo-owner")!.id,
      },
      app,
    );
  } finally {
    await closeAppDb();
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
  }
}

const message = (text: string): string => JSON.parse(text).error.message;

/** The `disabled` state and hint of one user's row menu. */
function menuOf(page: string, id: number) {
  const start = page.indexOf(`id="user-menu-${id}"`);
  assert.ok(start >= 0, `user ${id} has a menu`);
  const menu = page.slice(start, page.indexOf("</div>", start));
  const disabled = (action: string) =>
    new RegExp(`data-user-action="${action}"[^>]* disabled`).test(menu);
  return {
    member: disabled("member"),
    remove: disabled("remove"),
    hint: /<p class="hint">([^<]*)<\/p>/.exec(menu)?.[1],
  };
}

test("the only admin who can sign in cannot be removed or lose admin", async () => {
  // Password sign-in only: the GitHub admin cannot get in.
  await withServer({}, async (ask, { password, owner }) => {
    for (const [method, body] of [
      ["DELETE"],
      ["PATCH", { admin: false }],
    ] as const) {
      const answer = await ask(method, `/api/users/${password}`, body);
      assert.equal(answer.status, 409, `${method}: ${answer.text}`);
      assert.equal(message(answer.text), NO_SIGN_IN);
    }
    const page = (await ask("GET", "/settings/users")).text;
    assert.deepEqual(menuOf(page, password), {
      member: true,
      remove: true,
      hint: NO_SIGN_IN,
    });
    // The admin who cannot sign in may go, and the password admin is then
    // the last one.
    assert.equal((await ask("DELETE", `/api/users/${owner}`)).status, 204);
    const last = await ask("DELETE", `/api/users/${password}`);
    assert.equal(message(last.text), LAST_ADMIN);
  });
});

test("the password admin can be removed while GitHub sign-in is open", async () => {
  const auth = { password: true, github: true };
  await withServer({ auth }, async (ask, { password }) => {
    assert.equal((await ask("DELETE", `/api/users/${password}`)).status, 204);
  });
});

test("a save cannot close the only method an admin signs in with", async () => {
  await withServer({ authOverrides: {} }, async (ask, { owner }) => {
    // Only the password admin is left, so GitHub sign-in may close and the
    // password may not.
    assert.equal((await ask("DELETE", `/api/users/${owner}`)).status, 204);
    const closed = await ask("PUT", "/api/settings", {
      passwordAuthDisabled: true,
    });
    assert.equal(closed.status, 422, closed.text);
    assert.equal(JSON.parse(closed.text).error.code, "no_sign_in_admin");
    const other = await ask("PUT", "/api/settings", {
      githubAuthEnabled: false,
    });
    assert.equal(other.status, 200, other.text);
  });
});

test("a save that leaves the allowed login as it is brings nobody back", async () => {
  await withServer({ authOverrides: {} }, async (ask, { owner }) => {
    assert.equal((await ask("DELETE", `/api/users/${owner}`)).status, 204);
    const saved = await ask("PUT", "/api/settings", {
      githubOAuthAllowedUser: "octo-owner",
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(listed("octo-owner"), 0);
  });
});

test("a newly allowed login is logged, and a refused save takes it back", async () => {
  await withServer({ authOverrides: {} }, async (ask, { owner }) => {
    assert.equal((await ask("DELETE", `/api/users/${owner}`)).status, 204);
    // GitHub closes in the same save, so the new admin cannot sign in either,
    // and the password admin was demoted before it.
    getAppDb().exec(`UPDATE users SET is_admin = 0 WHERE github_login IS NULL`);
    getAppDb().exec(
      `INSERT INTO users (github_login, is_admin, created_at) VALUES ('other', 1, '2026-12-28T00:00:00Z')`,
    );
    const { token } = await createSession("other");
    const refused = await ask(
      "PUT",
      "/api/settings",
      { githubOAuthAllowedUser: "newcomer", githubAuthEnabled: false },
      token,
    );
    assert.equal(refused.status, 422, refused.text);
    assert.equal(listed("newcomer"), 0);
    assert.equal(added(), 0);
    const saved = await ask(
      "PUT",
      "/api/settings",
      { githubOAuthAllowedUser: "newcomer" },
      token,
    );
    assert.equal(saved.status, 200, saved.text);
    assert.equal(listed("newcomer"), 1);
    assert.equal(added(), 1);
  });
});

const listed = (login: string): number =>
  (
    getAppDb()
      .prepare(`SELECT COUNT(*) AS n FROM users WHERE github_login = ?`)
      .get(login) as { n: number }
  ).n;

const added = (): number =>
  (
    getAppDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_log WHERE summary = 'Added a user as an admin' AND target = '@newcomer'`,
      )
      .get() as { n: number }
  ).n;

/** Spends a new sign-in link and returns the status of each admin page. */
async function pagesAfterLink(app: App): Promise<number[]> {
  const token = await createLoginLink("localhost");
  const spent = await app.fetch(
    new Request("http://localhost/login/link", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `token=${token}`,
    }),
  );
  assert.equal(spent.status, 303);
  // punctuation: code, the first part of Set-Cookie is the pair
  const cookie = spent.headers.getSetCookie()[0]!.split(";")[0]!;
  const statuses: number[] = [];
  for (const path of ["/settings/users", "/settings/sign-in"]) {
    const page = await app.fetch(
      new Request(`http://localhost${path}`, { headers: { cookie } }),
    );
    statuses.push(page.status);
  }
  return statuses;
}

const restored = (): number =>
  (
    getAppDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_log WHERE summary = 'Restored the password sign-in as an admin'`,
      )
      .get() as { n: number }
  ).n;

test("a sign-in link restores a removed password admin", async () => {
  const auth = { password: true, github: true };
  await withServer({ auth }, async (ask, { password }, app) => {
    assert.equal((await ask("DELETE", `/api/users/${password}`)).status, 204);
    // Until a link is used, the password sign-in reaches nothing.
    assert.equal(
      (await ask("POST", "/api/login", { password: PASSWORD })).status,
      200,
    );
    assert.equal((await ask("GET", "/settings/users")).status, 403);
    assert.equal(restored(), 0);

    assert.deepEqual(await pagesAfterLink(app), [200, 200]);
    assert.equal(restored(), 1);
    assert.deepEqual(await pagesAfterLink(app), [200, 200]);
    assert.equal(restored(), 1);
  });
});

test("a sign-in link makes the password sign-in an admin again", async () => {
  const auth = { password: true, github: true };
  await withServer({ auth }, async (ask, { password }, app) => {
    const demoted = await ask("PATCH", `/api/users/${password}`, {
      admin: false,
    });
    assert.equal(demoted.status, 204, demoted.text);
    assert.deepEqual(await pagesAfterLink(app), [200, 200]);
    assert.equal(restored(), 1);
  });
});
