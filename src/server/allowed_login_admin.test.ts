/** While the `rbac` module is open, the GitHub login that is newly allowed to
 * sign in is made an admin, from the dashboard and from `set` alike, so a
 * changed login never leaves the dashboard without an admin. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readInstallId } from "../../ee/license/bind.ts";
import { LICENSE_KEYS } from "../../ee/license/keys.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { runSet } from "../cli/commands/set.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { createApp, type App } from "./app.ts";
import { createSession } from "./auth.ts";

isolateTestFile();

const PASSWORD = "allowed-login-test";
const DAY = 86_400_000;
const NOT_ADDED = /could not be added as an admin/i;

const signer = makeTestSigner();
// `set` takes no test key list, so this test process trusts the test key.
Object.assign(LICENSE_KEYS, signer.keys);

function request(
  app: App,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-requested-with": "co-maintainer",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  );
}

async function passwordSession(app: App): Promise<string> {
  const login = await request(app, undefined, "POST", "/api/login", {
    password: PASSWORD,
  });
  assert.equal(login.status, 200);
  return ((await login.json()) as { token: string }).token;
}

/** A dashboard where `alice` is the allowed GitHub login, with a license that
 * holds `modules`, or no license at all. */
async function withServer(
  modules: string[] | undefined,
  fn: (app: App) => Promise<void>,
): Promise<void> {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({
        auth: "gh",
        githubOAuthAllowedUser: "alice",
      });
      const app = createApp({ password: PASSWORD, licenseKeys: signer.keys });
      if (modules) {
        const now = Date.now();
        const text = signer.sign({
          install_id: readInstallId(getAppDb()),
          modules,
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        });
        const loaded = await request(
          app,
          await passwordSession(app),
          "POST",
          "/api/license",
          { text },
        );
        assert.equal(loaded.status, 200, await loaded.text());
      }
      await fn(app);
    } finally {
      await closeAppDb();
    }
  });
}

async function save(app: App, login: string): Promise<Response> {
  return request(app, await passwordSession(app), "PUT", "/api/settings", {
    githubOAuthAllowedUser: login,
  });
}

/** Runs `set` the way it runs on its own, with app.db not already open. */
async function set(...args: string[]): Promise<void> {
  await closeAppDb();
  try {
    await runSet(args);
  } finally {
    await openAppDb();
  }
}

const setLogin = (login: string) => set(`--github-oauth-allowed-user=${login}`);

/** The users as `login:admin`, the password sign-in having an empty login. */
function users(): string[] {
  const rows = getAppDb()
    .prepare("SELECT github_login, is_admin FROM users")
    .all() as { github_login: string | null; is_admin: number }[];
  return rows.map((row) => `${row.github_login ?? ""}:${row.is_admin}`).sort();
}

function addMember(login: string): void {
  getAppDb()
    .prepare(
      "INSERT INTO users (github_login, is_admin, created_at) VALUES (?, 0, ?)",
    )
    .run(login, new Date().toISOString());
}

/** Makes every write of a user row fail. */
function breakUserWrites(): void {
  for (const event of ["INSERT", "UPDATE"]) {
    getAppDb().exec(
      // punctuation: code, SQL ends a trigger statement with a semicolon
      `CREATE TRIGGER no_user_${event} BEFORE ${event} ON users BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`,
    );
  }
}

async function signsIn(app: App, login: string): Promise<void> {
  const { token } = await createSession(login);
  const answer = await request(app, token, "GET", "/api/settings");
  assert.equal(answer.status, 200, await answer.text());
}

const ways = {
  "the Settings API": async (app: App, login: string) => {
    const answer = await save(app, login);
    assert.equal(answer.status, 200, await answer.text());
  },
  set: async (_app: App, login: string) => setLogin(login),
};

for (const [way, change] of Object.entries(ways)) {
  test(`a login newly allowed through ${way} is an admin and can use the dashboard`, async () => {
    await withServer(["rbac"], async (app) => {
      assert.deepEqual(users(), [":1", "alice:1"]);
      await change(app, "bob");
      assert.equal(readConfig().githubOAuthAllowedUser, "bob");
      assert.deepEqual(users(), [":1", "alice:1", "bob:1"]);
      await signsIn(app, "bob");
    });
  });

  test(`a listed member allowed through ${way} becomes an admin in the same row`, async () => {
    await withServer(["rbac"], async (app) => {
      addMember("bob");
      await change(app, "bob");
      assert.deepEqual(users(), [":1", "alice:1", "bob:1"]);
    });
  });

  test(`a member listed in other letter case, allowed through ${way}, gets no second row`, async () => {
    await withServer(["rbac"], async (app) => {
      addMember("Bob");
      await change(app, "bob");
      assert.deepEqual(users(), [":1", "Bob:1", "alice:1"].sort());
    });
  });

  test(`without the rbac module a login set through ${way} writes no user`, async () => {
    for (const modules of [undefined, ["sso"]]) {
      await withServer(modules, async (app) => {
        await change(app, "bob");
        assert.equal(readConfig().githubOAuthAllowedUser, "bob");
        assert.deepEqual(users(), []);
      });
    }
  });
}

test("clearing the allowed login writes no user", async () => {
  await withServer(["rbac"], async (app) => {
    const answer = await save(app, "");
    assert.equal(answer.status, 200, await answer.text());
    assert.equal(readConfig().githubOAuthAllowedUser, undefined);
    assert.deepEqual(users(), [":1", "alice:1"]);
  });
  await withServer(["rbac"], async () => {
    await set("--unset=github-oauth-allowed-user");
    assert.equal(readConfig().githubOAuthAllowedUser, undefined);
    assert.deepEqual(users(), [":1", "alice:1"]);
  });
});

test("the Settings API keeps the old login when the admin cannot be written", async () => {
  await withServer(["rbac"], async (app) => {
    breakUserWrites();
    const answer = await save(app, "bob");
    const text = await answer.text();
    assert.ok(answer.status >= 400, `${answer.status}: ${text}`);
    assert.match(text, NOT_ADDED);
    assert.equal(readConfig().githubOAuthAllowedUser, "alice");
    assert.deepEqual(users(), [":1", "alice:1"]);
  });
});

test("set keeps the old login when the admin cannot be written", async () => {
  await withServer(["rbac"], async () => {
    breakUserWrites();
    await assert.rejects(() => setLogin("bob"), NOT_ADDED);
    assert.equal(readConfig().githubOAuthAllowedUser, "alice");
    assert.deepEqual(users(), [":1", "alice:1"]);
  });
});

// With no user at all every named route refuses, so `set` is the way in.
test("set fills an empty user list with the admins when rbac is open", async () => {
  await withServer(["rbac"], async (app) => {
    getAppDb().exec("DELETE FROM users");
    await setLogin("bob");
    const listed = users();
    assert.ok(listed.includes(":1"), `password user missing: ${listed}`);
    assert.ok(listed.includes("bob:1"), `allowed login missing: ${listed}`);
    await signsIn(app, "bob");
  });
});
