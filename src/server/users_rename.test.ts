/** A session names its user by login, so renaming a GitHub account ends the
 * sessions opened under the old name. */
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

type Account = { id: number; login: string };

const OWNER: Account = { id: 501, login: "octo-owner" };
const MIA: Account = { id: 601, login: "mia-dev" };
const ON_GITHUB = [OWNER, MIA];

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
        modules: ["rbac"],
        issued_at: iso(now - DAY),
        not_before: iso(now - DAY),
        expires_at: iso(now + 200 * DAY),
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

test("a renamed account leaves no session under its old name", async () => {
  await withServer(async ({ admin, signIn }) => {
    const added = await admin.send("POST", "/api/users", {
      username: MIA.login,
    });
    assert.equal(added.status, 201, added.text);
    const { user: old } = await signIn(MIA);
    assert.equal((await old.send("GET", "/api/me")).status, 200);

    const renamed = { id: MIA.id, login: "mia-renamed" };
    const { user, refusal } = await signIn(renamed);
    assert.equal(refusal, "");
    assert.equal((await user.send("GET", "/api/me")).status, 200);
    assert.equal((await old.send("GET", "/api/me")).status, 401);
  });
});
