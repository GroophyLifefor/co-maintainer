/** Settings, Users: an admin decides who can sign in and who is an admin.
 *
 * What these tests expect of the server, with the `rbac` module:
 *
 * - `GET /settings/users` is the page.
 * - `POST /api/users` with `{ username }` adds that GitHub account as a Member.
 * - `PATCH /api/users/:id` with `{ admin }` makes or removes an admin.
 * - `DELETE /api/users/:id/github` unlinks the user's GitHub account.
 * - `DELETE /api/users/:id` removes the user.
 *
 * `:id` is the row in the `users` table, and every change under `/api/` takes
 * the CSRF header. A name GitHub does not know and a change that would leave
 * no admin answer with the message in `error.message`, the second with 409.
 * An audit log row names the account in `target`.
 *
 * GitHub is a stand-in that replaces `fetch`, so nothing leaves the machine.
 * There are two users at the start, both admins: the password sign-in and the
 * GitHub account allowed to sign in. */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp, type App } from "./app.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

const root = isolateTestFile();

const DAY = 86_400_000;
const PASSWORD = "correct-horse";
const ORIGIN = "http://localhost";

const UNKNOWN_NAME = "No GitHub user with that name.";
const NOT_ON_SERVER =
  "Your GitHub account is not on this server. Ask an admin.";
const LAST_ADMIN = "At least one admin is needed.";

type Account = { id: number; login: string };

const OWNER: Account = { id: 501, login: "octo-owner" };
const MIA: Account = { id: 601, login: "mia-dev" };
const LEE: Account = { id: 602, login: "lee-dev" };
const SAM: Account = { id: 603, login: "sam-dev" };
const ON_GITHUB = [OWNER, MIA, LEE, SAM];

/** GitHub's side: the accounts that exist, and the sign-in flow. */
const github = {
  /** The account the person at the browser is signed in to on GitHub. */
  account: OWNER,
  issued: 0,
  codes: new Map<string, Account>(),
  accessTokens: new Map<string, Account>(),
};

function issueTokens(account: Account): Response {
  github.issued += 1;
  const access = `ghu_access_${github.issued}`;
  github.accessTokens.set(access, account);
  return Response.json({
    access_token: access,
    expires_in: 8 * 60 * 60,
    refresh_token: `ghr_refresh_${github.issued}`,
    refresh_token_expires_in: 183 * 24 * 60 * 60,
    token_type: "bearer",
    scope: "",
  });
}

async function fakeGithub(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const notFound = Response.json({ message: "Not Found" }, { status: 404 });
  if (
    url.hostname === "github.com" &&
    url.pathname === "/login/oauth/access_token"
  ) {
    const text = await request.text();
    const fields: Record<string, string> = text.startsWith("{")
      ? JSON.parse(text)
      : Object.fromEntries(new URLSearchParams(text));
    const code = fields.code ?? url.searchParams.get("code") ?? "";
    const account = github.codes.get(code);
    return account
      ? issueTokens(account)
      : Response.json({ error: "bad_verification_code" });
  }
  if (url.hostname !== "api.github.com") return notFound;
  if (url.pathname === "/user") {
    const token = (request.headers.get("authorization") ?? "").split(" ").pop();
    const account = github.accessTokens.get(token ?? "");
    return account
      ? Response.json({ id: account.id, login: account.login })
      : Response.json({ message: "Bad credentials" }, { status: 401 });
  }
  const named = /^\/users\/([^/]+)$/.exec(url.pathname);
  const found = ON_GITHUB.find(
    (account) => account.login === named?.[1]?.toLowerCase(),
  );
  return found
    ? Response.json({ id: found.id, login: found.login, type: "User" })
    : notFound;
}

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = fakeGithub as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

type Answer = { status: number; text: string; location: string };

/** One browser: it keeps the cookies the server sets. */
type Browser = {
  send(method: string, path: string, body?: unknown): Promise<Answer>;
};

function browser(app: App): Browser {
  const cookies = new Map<string, string>();
  return {
    async send(method, path, body) {
      const headers = new Headers({
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      });
      const pairs = [...cookies].map(([name, value]) => `${name}=${value}`);
      // punctuation: code, a Cookie header separates its pairs with a semicolon
      const jar = pairs.join("; ");
      if (jar) headers.set("cookie", jar);
      const response = await app.fetch(
        new Request(new URL(path, ORIGIN), {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      for (const cookie of response.headers.getSetCookie()) {
        // punctuation: code, the first part of Set-Cookie is the pair
        const pair = cookie.split(";")[0]!;
        const at = pair.indexOf("=");
        const value = pair.slice(at + 1);
        if (value) cookies.set(pair.slice(0, at), value);
        else cookies.delete(pair.slice(0, at));
      }
      return {
        status: response.status,
        text: await response.text(),
        location: response.headers.get("location") ?? "",
      };
    },
  };
}

type Server = {
  /** Signed in with the password, an admin. */
  admin: Browser;
  /** A new browser that presses Sign in with GitHub as `account`. `refusal`
   * is what the sign-in page was told, empty when it went through. */
  signIn(account: Account): Promise<{ user: Browser; refusal: string }>;
};

async function signInWithGithub(app: App, account: Account) {
  github.account = account;
  const user = browser(app);
  const started = await user.send("GET", "/auth/github");
  assert.equal(started.status, 303, "the sign-in goes to GitHub");
  const authorize = new URL(started.location);
  const code = `code-${github.codes.size + 1}`;
  github.codes.set(code, github.account);
  const back = new URL(authorize.searchParams.get("redirect_uri") ?? "");
  back.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  back.searchParams.set("code", code);
  const done = await user.send("GET", back.pathname + back.search);
  const refusal =
    new URL(done.location || "/", ORIGIN).searchParams.get("error") ?? "";
  return { user, refusal };
}

async function withServer(
  fn: (server: Server) => Promise<void>,
  seats?: number,
): Promise<void> {
  const previous = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  try {
    await openAppDb();
    await writeUserConfig({
      auth: "pat",
      githubPat: "server-token",
      githubOAuthAllowedUser: OWNER.login,
    });
    const signer = makeTestSigner();
    const app = createApp({
      password: PASSWORD,
      auth: { password: true, github: true },
      githubOAuth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        allowedUser: OWNER.login,
      },
      licenseKeys: signer.keys,
    });
    const admin = browser(app);
    const signedIn = await admin.send("POST", "/api/login", {
      password: PASSWORD,
    });
    assert.equal(signedIn.status, 200, signedIn.text);
    const now = Date.now();
    const loaded = await admin.send("POST", "/api/license", {
      text: signer.sign({
        install_id: readInstallId(getAppDb()),
        modules: ["rbac", "audit"],
        issued_at: iso(now - DAY),
        not_before: iso(now - DAY),
        expires_at: iso(now + 200 * DAY),
        ...(seats === undefined ? {} : { seats }),
      }),
    });
    assert.equal(loaded.status, 200, loaded.text);
    await fn({
      admin,
      signIn: (account) => signInWithGithub(app, account),
    });
  } finally {
    await closeAppDb();
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
  }
}

type UserRow = {
  id: number;
  github_login: string | null;
  is_admin: number;
};

function users(): UserRow[] {
  return getAppDb()
    .prepare(`SELECT id, github_login, is_admin FROM users ORDER BY id`)
    .all() as UserRow[];
}

/** The id of the user with this GitHub login, `null` for the password user. */
function idOf(login: string | null): number {
  const row = users().find(
    (user) => (user.github_login?.toLowerCase() ?? null) === login,
  );
  assert.ok(row, `${login ?? "the password user"} is on the list`);
  return row.id;
}

async function add(admin: Browser, account: Account): Promise<number> {
  const answer = await admin.send("POST", "/api/users", {
    username: account.login,
  });
  assert.ok(
    answer.status === 200 || answer.status === 201,
    `add ${account.login} answered ${answer.status}: ${answer.text}`,
  );
  return idOf(account.login);
}

async function change(
  user: Browser,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const answer = await user.send(method, path, body);
  assert.ok(
    answer.status >= 200 && answer.status < 300,
    `${method} ${path} answered ${answer.status}: ${answer.text}`,
  );
}

async function signedIn(account: Account, server: Server): Promise<Browser> {
  const { user, refusal } = await server.signIn(account);
  assert.equal(refusal, "", `${account.login} signs in`);
  const me = await user.send("GET", "/api/me");
  assert.equal(me.status, 200, `${account.login} has a session`);
  assert.equal(JSON.parse(me.text).username.toLowerCase(), account.login);
  return user;
}

/** Puts `lead` in a new team as its lead. */
function makeLead(lead: number): void {
  const db = getAppDb();
  const team = db
    .prepare(`INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`)
    .get("core", new Date().toISOString()) as { id: number };
  db.prepare(
    `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, 'lead')`,
  ).run(team.id, String(lead));
}

const MENU = 'href="/settings/users"';

test("a Member and a Team lead get 403 on every Users endpoint and have no Users menu", async () => {
  await withServer(async (server) => {
    const { admin } = server;
    const mia = await add(admin, MIA);
    makeLead(await add(admin, LEE));
    const owner = idOf(OWNER.login);

    const adminHome = await admin.send("GET", "/");
    assert.ok(adminHome.text.includes(MENU), "an admin has the Users menu");
    assert.equal((await admin.send("GET", "/settings/users")).status, 200);

    for (const account of [MIA, LEE]) {
      const user = await signedIn(account, server);
      const home = await user.send("GET", "/");
      assert.equal(home.status, 200);
      assert.ok(!home.text.includes(MENU), `${account.login} sees the menu`);
      const before = users();
      const asked: [string, string, unknown?][] = [
        ["GET", "/settings/users"],
        ["POST", "/api/users", { username: SAM.login }],
        ["PATCH", `/api/users/${mia}`, { admin: true }],
        ["PATCH", `/api/users/${owner}`, { admin: false }],
        ["DELETE", `/api/users/${owner}/github`],
        ["DELETE", `/api/users/${owner}`],
      ];
      for (const [method, path, body] of asked) {
        const answer = await user.send(method, path, body);
        assert.equal(answer.status, 403, `${account.login} ${method} ${path}`);
      }
      assert.deepEqual(users(), before, `${account.login} changed the users`);
    }
  });
});

test("adding a name GitHub does not know says so and adds nobody", async () => {
  await withServer(async ({ admin }) => {
    const before = users();
    const answer = await admin.send("POST", "/api/users", {
      username: "nobody-by-this-name",
    });
    assert.ok(
      answer.status >= 400 && answer.status < 500,
      `answered ${answer.status}: ${answer.text}`,
    );
    assert.equal(JSON.parse(answer.text).error.message, UNKNOWN_NAME);
    assert.deepEqual(users(), before);
  });
});

test("a GitHub account signs in only after an admin added it", async () => {
  await withServer(async (server) => {
    const refused = await server.signIn(MIA);
    assert.equal(refused.refusal, NOT_ON_SERVER);
    assert.equal((await refused.user.send("GET", "/api/me")).status, 401);

    await add(server.admin, MIA);
    assert.equal(
      users().find((u) => u.github_login === MIA.login)?.is_admin,
      0,
    );
    await signedIn(MIA, server);

    const other = await server.signIn(SAM);
    assert.equal(
      other.refusal,
      NOT_ON_SERVER,
      "adding one opens only that one",
    );
  });
});

test("removing a user ends their open session and revokes their tokens", async () => {
  await withServer(async (server) => {
    const { admin } = server;
    const mia = await add(admin, MIA);
    const open = await signedIn(MIA, server);
    const linked = () =>
      getAppDb()
        .prepare(`SELECT 1 AS one FROM github_links WHERE user_id = ?`)
        .all(mia).length;
    assert.equal(linked(), 1, "the sign-in stored the GitHub tokens");

    await change(admin, "DELETE", `/api/users/${mia}`);

    assert.equal((await open.send("GET", "/api/me")).status, 401);
    assert.equal(linked(), 0, "the GitHub tokens are gone");
    assert.equal((await server.signIn(MIA)).refusal, NOT_ON_SERVER);

    // Adding them again must not bring the old session back.
    await add(admin, MIA);
    assert.equal((await open.send("GET", "/api/me")).status, 401);
  });
});

test("making and removing an admin takes effect on the next request", async () => {
  await withServer(async (server) => {
    const { admin } = server;
    const mia = await add(admin, MIA);
    const open = await signedIn(MIA, server);
    assert.equal((await open.send("GET", "/settings/users")).status, 403);

    await change(admin, "PATCH", `/api/users/${mia}`, { admin: true });
    assert.equal((await open.send("GET", "/settings/users")).status, 200);

    await change(admin, "PATCH", `/api/users/${mia}`, { admin: false });
    assert.equal((await open.send("GET", "/settings/users")).status, 403);
  });
});

async function refusedAsLastAdmin(
  user: Browser,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const before = users();
  const answer = await user.send(method, path, body);
  assert.equal(answer.status, 409, `${method} ${path}: ${answer.text}`);
  assert.equal(JSON.parse(answer.text).error.message, LAST_ADMIN);
  assert.deepEqual(users(), before, `${method} ${path} changed the users`);
}

test("the last admin cannot be removed or lose admin", async () => {
  await withServer(async ({ admin }) => {
    await add(admin, MIA);
    const password = idOf(null);
    await change(admin, "PATCH", `/api/users/${idOf(OWNER.login)}`, {
      admin: false,
    });

    await refusedAsLastAdmin(admin, "PATCH", `/api/users/${password}`, {
      admin: false,
    });
    await refusedAsLastAdmin(admin, "DELETE", `/api/users/${password}`);
  });
});

test("the last admin is protected when it is a GitHub account too", async () => {
  await withServer(async (server) => {
    const owner = await signedIn(OWNER, server);
    const id = idOf(OWNER.login);
    await change(owner, "PATCH", `/api/users/${idOf(null)}`, { admin: false });

    await refusedAsLastAdmin(owner, "PATCH", `/api/users/${id}`, {
      admin: false,
    });
    await refusedAsLastAdmin(owner, "DELETE", `/api/users/${id}`);
  });
});

type AuditRow = { actor: string; summary: string; target: string | null };

function auditRows(): AuditRow[] {
  return getAppDb()
    .prepare(`SELECT actor, summary, target FROM audit_log ORDER BY id`)
    .all() as AuditRow[];
}

test("each add, admin change, unlink and remove writes one audit log row", async () => {
  await withServer(async (server) => {
    const { admin } = server;
    const actor = auditRows().at(-1)!.actor;
    const summaries: string[] = [];
    async function one(label: string, fn: () => Promise<unknown>) {
      const before = auditRows().length;
      await fn();
      const added = auditRows().slice(before);
      assert.equal(added.length, 1, `${label} writes one row`);
      assert.equal(added[0]!.actor, actor, `${label} names who did it`);
      assert.match(added[0]!.target ?? "", /^@?mia-dev$/i, `${label} target`);
      assert.ok(added[0]!.summary.trim(), `${label} names the action`);
      summaries.push(added[0]!.summary);
    }

    await one("add", () => add(admin, MIA));
    const mia = idOf(MIA.login);
    await one("make admin", () =>
      change(admin, "PATCH", `/api/users/${mia}`, { admin: true }),
    );
    await one("remove admin", () =>
      change(admin, "PATCH", `/api/users/${mia}`, { admin: false }),
    );
    await signedIn(MIA, server);
    await one("unlink", () =>
      change(admin, "DELETE", `/api/users/${mia}/github`),
    );
    assert.equal(
      getAppDb()
        .prepare(`SELECT 1 AS one FROM github_links WHERE user_id = ?`)
        .all(mia).length,
      0,
      "the link and its tokens are gone",
    );
    await one("remove", () => change(admin, "DELETE", `/api/users/${mia}`));

    assert.equal(
      new Set(summaries).size,
      summaries.length,
      `each action reads differently: ${summaries.join(" | ")}`,
    );
  });
});

test("dashboard users are not license seats", async () => {
  // A license of one seat: three more dashboard users still fit.
  await withServer(async ({ admin }) => {
    const license = async () => (await admin.send("GET", "/api/license")).text;
    const before = await license();
    assert.match(before, /Seats: 1\./);
    for (const account of [MIA, LEE, SAM]) await add(admin, account);
    assert.equal(await license(), before);
    assert.equal(users().length, 5);
  }, 1);
});
