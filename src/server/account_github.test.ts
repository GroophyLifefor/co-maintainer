/** The Account page and the one GitHub account a user links to it.
 *
 * What these tests expect of the server:
 *
 * - `GET /settings/account` is the page. It reads the link, and an access token
 *   that is about to expire is refreshed by the time the page is shown.
 * - `GET /auth/github/link` starts linking: it redirects to GitHub. The Link
 *   and Change buttons of the page point to it. GitHub sends the browser back
 *   to an address under `/auth/github/callback`.
 * - `DELETE /api/account/github` unlinks, with the CSRF header like every
 *   other change under `/api/`.
 *
 * GitHub is a stand-in that replaces `fetch`, so nothing leaves the machine.
 * The server has a license with the `rbac` module. There are two users: the
 * password sign-in and the GitHub account allowed to sign in. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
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
const EIGHT_HOURS = 8 * 60 * 60;
const SIX_MONTHS = 183 * 24 * 60 * 60;
const ABOUT_TO_EXPIRE = 60;

const OWNER = { id: 501, login: "octo-owner" };
const OTHER = { id: 777, login: "hubot-dev" };

const NOT_LINKED = [
  "Link your GitHub account",
  "You see the repositories that account can access.",
  "Until you link one, you see no repositories.",
  "Link GitHub account",
];
const ALREADY_LINKED = "This GitHub account is already linked to another user.";
const NOT_CONFIRMED = "GitHub did not confirm the account. Try again.";
const EXPIRED = "Your GitHub link expired. Link again.";

type Account = { id: number; login: string };

/** GitHub's side of the user sign-in flow. */
const github = {
  /** The account the person at the browser is signed in to on GitHub. */
  account: OWNER as Account,
  /** `expires_in` of the access tokens handed out from now on. */
  expiresIn: EIGHT_HOURS,
  refreshFails: false,
  codeFails: false,
  userFails: false,
  issued: 0,
  codes: new Map<string, Account>(),
  accessTokens: new Map<string, Account>(),
  refreshTokens: new Map<string, Account>(),
  /** Every access and refresh token ever handed out. */
  secrets: [] as string[],
  /** The refresh token of every refresh request, in order. */
  refreshes: [] as string[],
  /** The GitHub id each successful refresh was for. */
  refreshedIds: [] as number[],
  lastRefreshToken: "",
};

function resetGithub(): void {
  github.account = OWNER;
  github.expiresIn = EIGHT_HOURS;
  github.refreshFails = false;
  github.codeFails = false;
  github.userFails = false;
  github.codes.clear();
  github.accessTokens.clear();
  github.refreshTokens.clear();
  github.secrets = [];
  github.refreshes = [];
  github.refreshedIds = [];
  github.lastRefreshToken = "";
}

function issueTokens(account: Account): Response {
  github.issued += 1;
  const access = `ghu_access_secret_${github.issued}_value`;
  const refresh = `ghr_refresh_secret_${github.issued}_value`;
  github.accessTokens.set(access, account);
  github.refreshTokens.set(refresh, account);
  github.secrets.push(access, refresh);
  github.lastRefreshToken = refresh;
  return Response.json({
    access_token: access,
    expires_in: github.expiresIn,
    refresh_token: refresh,
    refresh_token_expires_in: SIX_MONTHS,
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
  if (
    url.hostname === "github.com" &&
    url.pathname === "/login/oauth/access_token"
  ) {
    const text = await request.text();
    const params = new URLSearchParams(url.search);
    const fields: Record<string, string> = text.startsWith("{")
      ? JSON.parse(text)
      : Object.fromEntries(new URLSearchParams(text));
    for (const [name, value] of Object.entries(fields)) params.set(name, value);
    if (params.get("grant_type") === "refresh_token") {
      const token = params.get("refresh_token") ?? "";
      github.refreshes.push(token);
      const account = github.refreshTokens.get(token);
      if (github.refreshFails || !account) {
        return Response.json({ error: "bad_refresh_token" });
      }
      // GitHub rotates: a refresh token works once.
      github.refreshTokens.delete(token);
      github.refreshedIds.push(account.id);
      return issueTokens(account);
    }
    const account = github.codes.get(params.get("code") ?? "");
    if (github.codeFails || !account) {
      return Response.json({ error: "bad_verification_code" });
    }
    return issueTokens(account);
  }
  if (url.hostname === "api.github.com" && url.pathname === "/user") {
    const token = (request.headers.get("authorization") ?? "").split(" ").pop();
    const account = github.accessTokens.get(token ?? "");
    if (github.userFails || !account) {
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    return Response.json({ id: account.id, login: account.login });
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
}

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = fakeGithub as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

/** One browser: it keeps the cookies the server sets. */
type Browser = {
  send(path: string, init?: RequestInit): Promise<Response>;
  /** The page's HTML after any redirects. */
  open(path: string): Promise<string>;
};

function browser(app: App): Browser {
  const cookies = new Map<string, string>();
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const pairs = [...cookies].map(([name, value]) => `${name}=${value}`);
    // punctuation: code, a Cookie header separates its pairs with a semicolon
    const jar = pairs.join("; ");
    if (jar) headers.set("cookie", jar);
    const response = await app.fetch(
      new Request(new URL(path, ORIGIN), { ...init, headers }),
    );
    for (const cookie of response.headers.getSetCookie()) {
      // punctuation: code, the first part of Set-Cookie is the pair
      const pair = cookie.split(";")[0]!;
      const at = pair.indexOf("=");
      const value = pair.slice(at + 1);
      if (value) cookies.set(pair.slice(0, at), value);
      else cookies.delete(pair.slice(0, at));
    }
    return response;
  };
  const open = async (path: string) => {
    let response = await send(path);
    for (let hop = 0; hop < 5 && response.status >= 300; hop++) {
      response = await send(response.headers.get("location") ?? "/");
    }
    assert.equal(response.status, 200, `GET ${path}`);
    return await response.text();
  };
  return { send, open };
}

/** What a person reads on the page. */
function words(html: string): string {
  return html
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

/** Follows GitHub's authorize redirect and comes back to the server. Returns
 * the words of the page the browser ends on. `cancel` presses Cancel at
 * GitHub. */
async function throughGithub(
  user: Browser,
  start: string,
  cancel = false,
): Promise<string> {
  const started = await user.send(start);
  assert.equal(started.status, 303, `GET ${start} redirects to GitHub`);
  const authorize = new URL(started.headers.get("location") ?? "", ORIGIN);
  assert.equal(
    authorize.origin + authorize.pathname,
    "https://github.com/login/oauth/authorize",
  );
  assert.equal(authorize.searchParams.get("client_id"), "client-id");
  const back = new URL(authorize.searchParams.get("redirect_uri") ?? "");
  assert.ok(
    back.href.startsWith(`${ORIGIN}/auth/github/callback`),
    `GitHub only returns to the App's callback address, got ${back.href}`,
  );
  back.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  if (cancel) {
    back.searchParams.set("error", "access_denied");
  } else {
    const code = `code-${github.codes.size + 1}`;
    github.codes.set(code, github.account);
    back.searchParams.set("code", code);
  }
  return words(await user.open(back.pathname + back.search));
}

async function link(user: Browser, account: Account): Promise<string> {
  github.account = account;
  return await throughGithub(user, "/auth/github/link");
}

async function accountPage(user: Browser): Promise<string> {
  return words(await user.open("/settings/account"));
}

function assertLinked(page: string, login: string): void {
  assert.match(page, new RegExp(`GitHub:\\s*@${login}(?![\\w-])`));
  assert.match(page, /Change/);
  assert.match(page, /Unlink/);
  assert.doesNotMatch(page, /Until you link one/);
  assert.ok(!page.includes(EXPIRED), "the link is not expired");
}

function assertNotLinked(page: string): void {
  for (const text of NOT_LINKED) assert.ok(page.includes(text), text);
  assert.doesNotMatch(page, /GitHub:\s*@/);
}

type Server = {
  /** Signed in with the password. */
  admin: Browser;
  /** Signs in with GitHub as `account`, in a browser of its own. */
  signInWithGithub(account?: Account): Promise<Browser>;
};

async function withServer(fn: (server: Server) => Promise<void>) {
  const previous = getEnv("CM_APP_DB");
  const path = join(mkdtempSync(join(root, "db-")), "app.db");
  setEnv("CM_APP_DB", path);
  resetGithub();
  try {
    await openAppDb();
    await writeUserConfig({ githubOAuthAllowedUser: OWNER.login });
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
    const signedIn = await admin.send("/api/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(signedIn.status, 200);
    const now = Date.now();
    const loaded = await admin.send("/api/license", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      },
      body: JSON.stringify({
        text: signer.sign({
          install_id: readInstallId(getAppDb()),
          modules: ["rbac"],
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        }),
      }),
    });
    assert.equal(loaded.status, 200);
    await fn({
      admin,
      signInWithGithub: async (account = OWNER) => {
        github.account = account;
        const user = browser(app);
        await throughGithub(user, "/auth/github");
        return user;
      },
    });
  } finally {
    await closeAppDb();
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
  }
}

async function unlink(user: Browser): Promise<void> {
  const response = await user.send("/api/account/github", {
    method: "DELETE",
    headers: { "x-requested-with": "co-maintainer" },
  });
  assert.ok(response.ok, `unlink answered ${response.status}`);
}

async function username(user: Browser): Promise<string> {
  const response = await user.send("/api/me");
  assert.equal(response.status, 200);
  return ((await response.json()) as { username: string }).username;
}

test("without a link the page says so and offers to link", async () => {
  await withServer(async ({ admin }) => {
    const html = await admin.open("/settings/account");
    assertNotLinked(words(html));
    assert.match(html, /href="\/auth\/github\/link"/);
  });
});

test("linking names the GitHub account and keeps the user signed in as before", async () => {
  await withServer(async ({ admin }) => {
    const before = await username(admin);
    await link(admin, OTHER);
    const html = await admin.open("/settings/account");
    assertLinked(words(html), OTHER.login);
    assert.match(html, /href="\/auth\/github\/link"/, "Change links again");
    assert.equal(await username(admin), before);
  });
});

test("signing in with GitHub links the account without a second step", async () => {
  await withServer(async ({ signInWithGithub }) => {
    github.expiresIn = ABOUT_TO_EXPIRE;
    const owner = await signInWithGithub();
    const fromSignIn = github.lastRefreshToken;
    assertLinked(await accountPage(owner), OWNER.login);
    assert.equal(
      github.refreshes[0],
      fromSignIn,
      "the sign-in's refresh token was kept",
    );
  });
});

test("the link is held by GitHub's numeric id, so a renamed login still matches", async () => {
  await withServer(async ({ admin, signInWithGithub }) => {
    const owner = await signInWithGithub();
    const page = await link(admin, { id: OWNER.id, login: "octo-renamed" });
    assert.ok(page.includes(ALREADY_LINKED), "same id under a new login");
    assertNotLinked(await accountPage(admin));
    assertLinked(await accountPage(owner), OWNER.login);
  });
});

test("linking the same account again after a rename shows the new login", async () => {
  await withServer(async ({ admin }) => {
    await link(admin, OTHER);
    const page = await link(admin, { id: OTHER.id, login: "hubot-renamed" });
    assert.ok(!page.includes(ALREADY_LINKED));
    assertLinked(await accountPage(admin), "hubot-renamed");
  });
});

test("an account linked to another user is refused and nothing changes", async () => {
  await withServer(async ({ admin, signInWithGithub }) => {
    const owner = await signInWithGithub();
    await link(admin, OTHER);
    const page = await link(admin, OWNER);
    assert.ok(page.includes(ALREADY_LINKED), ALREADY_LINKED);
    assertLinked(await accountPage(admin), OTHER.login);
    assertLinked(await accountPage(owner), OWNER.login);
  });
});

test("Cancel or an error at GitHub says so and keeps the old link", async () => {
  await withServer(async ({ admin }) => {
    github.expiresIn = ABOUT_TO_EXPIRE;
    await link(admin, OTHER);
    github.account = { id: 900, login: "someone-new" };

    const cancelled = await throughGithub(admin, "/auth/github/link", true);
    assert.ok(cancelled.includes(NOT_CONFIRMED), "cancelled");

    github.codeFails = true;
    const refused = await throughGithub(admin, "/auth/github/link");
    assert.ok(refused.includes(NOT_CONFIRMED), "the code was not accepted");
    github.codeFails = false;

    github.userFails = true;
    const unnamed = await throughGithub(admin, "/auth/github/link");
    assert.ok(unnamed.includes(NOT_CONFIRMED), "the account was not named");
    github.userFails = false;

    github.refreshedIds = [];
    assertLinked(await accountPage(admin), OTHER.login);
    assert.deepEqual(github.refreshedIds, [OTHER.id], "the old tokens stayed");
  });
});

test("an access token about to expire is refreshed with the newest refresh token", async () => {
  await withServer(async ({ admin }) => {
    github.expiresIn = ABOUT_TO_EXPIRE;
    await link(admin, OTHER);
    const first = github.lastRefreshToken;
    github.refreshes = [];

    assertLinked(await accountPage(admin), OTHER.login);
    assert.equal(github.refreshes[0], first);

    const second = github.lastRefreshToken;
    github.refreshes = [];
    assertLinked(await accountPage(admin), OTHER.login);
    assert.equal(github.refreshes[0], second, "the rotated token was stored");
  });
});

test("an access token with hours left is not refreshed", async () => {
  await withServer(async ({ admin }) => {
    await link(admin, OTHER);
    assertLinked(await accountPage(admin), OTHER.login);
    assert.deepEqual(github.refreshes, []);
  });
});

test("a failed refresh leaves the account unlinked and the page says it expired", async () => {
  await withServer(async ({ admin }) => {
    github.expiresIn = ABOUT_TO_EXPIRE;
    await link(admin, OTHER);
    github.refreshFails = true;

    for (const visit of ["first", "second"]) {
      const html = await admin.open("/settings/account");
      const page = words(html);
      assert.ok(page.includes(EXPIRED), `${visit} visit: ${EXPIRED}`);
      assert.match(html, /href="\/auth\/github\/link"/);
      assert.doesNotMatch(page, /GitHub:\s*@/);
    }

    // Linking again works and clears the message.
    github.refreshFails = false;
    github.expiresIn = EIGHT_HOURS;
    await link(admin, OTHER);
    assertLinked(await accountPage(admin), OTHER.login);
  });
});

test("Unlink drops the link and its tokens, and frees the account", async () => {
  await withServer(async ({ admin, signInWithGithub }) => {
    github.expiresIn = ABOUT_TO_EXPIRE;
    await link(admin, OTHER);
    await unlink(admin);
    github.refreshes = [];

    const page = await accountPage(admin);
    assertNotLinked(page);
    assert.ok(!page.includes(EXPIRED), "unlinked, not expired");
    assert.deepEqual(github.refreshes, [], "no token is left to refresh");

    // The owner's own link goes too, and the password user can then take it.
    github.expiresIn = EIGHT_HOURS;
    const owner = await signInWithGithub();
    await unlink(owner);
    assertNotLinked(await accountPage(owner));
    await link(admin, OWNER);
    assertLinked(await accountPage(admin), OWNER.login);
  });
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

test("no access or refresh token is written to disk in plain text", async () => {
  await withServer(async ({ admin, signInWithGithub }) => {
    await signInWithGithub();
    github.expiresIn = ABOUT_TO_EXPIRE;
    await link(admin, OTHER);
    assertLinked(await accountPage(admin), OTHER.login);
    assert.ok(github.refreshes.length > 0, "a refreshed pair is stored too");

    const files = filesUnder(root);
    assert.ok(files.some((path) => path.endsWith("app.db")));
    for (const path of files) {
      const bytes = readFileSync(path);
      for (const secret of github.secrets) {
        const raw = Buffer.from(secret);
        for (const form of [
          secret,
          raw.toString("base64"),
          raw.toString("base64url"),
          raw.toString("hex"),
        ]) {
          assert.ok(!bytes.includes(form), `a token is readable in ${path}`);
        }
      }
    }
  });
});
