/** The GitHub OAuth callback address behind a reverse proxy. With
 * `trustProxy` it is the address the browser reached, taken from
 * `x-forwarded-host` and `x-forwarded-proto`. Without it those headers are
 * ignored. GitHub is a stand-in that replaces `fetch`. The server has a
 * license with the `rbac` module, so a signed in user can link an account. */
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
/** Where the proxy reaches the server, and the address the browser used. */
const INNER = "http://example.com";
const FORWARDED = {
  "x-forwarded-host": "example.com",
  "x-forwarded-proto": "https",
};
const PUBLIC_CALLBACK = "https://example.com/auth/github/callback";

/** The `redirect_uri` of every token exchange GitHub received. */
let exchanged: string[] = [];

async function fakeGithub(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname === "/login/oauth/access_token") {
    const text = await request.text();
    const fields: Record<string, string> = text.startsWith("{")
      ? JSON.parse(text)
      : Object.fromEntries(new URLSearchParams(text));
    exchanged.push(
      fields.redirect_uri ?? url.searchParams.get("redirect_uri") ?? "",
    );
    return Response.json({ access_token: "token", token_type: "bearer" });
  }
  if (url.hostname === "api.github.com" && url.pathname === "/user") {
    return Response.json({ id: 501, login: "octocat" });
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

async function withApp(trustProxy: boolean, fn: (app: App) => Promise<void>) {
  const previous = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  exchanged = [];
  try {
    await openAppDb();
    await writeUserConfig({ githubOAuthAllowedUser: "octocat" });
    const signer = makeTestSigner();
    const app = createApp({
      password: PASSWORD,
      auth: { password: true, github: true },
      githubOAuth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        allowedUser: "octocat",
      },
      licenseKeys: signer.keys,
      trustProxy,
    });
    const signedIn = await send(app, "/api/login", "", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(signedIn.status, 200);
    const now = Date.now();
    const loaded = await send(app, "/api/license", cookiesOf(signedIn), {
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
    await fn(app);
  } finally {
    await closeAppDb();
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
  }
}

/** A request as it arrives through the proxy, forwarded headers included. */
async function send(
  app: App,
  path: string,
  cookie: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(FORWARDED)) {
    headers.set(name, value);
  }
  if (cookie) headers.set("cookie", cookie);
  return await app.fetch(new Request(`${INNER}${path}`, { ...init, headers }));
}

/** The `name=value` pairs a response set, as a `Cookie` header. */
function cookiesOf(response: Response): string {
  const pairs = response.headers
    .getSetCookie()
    // punctuation: code, the first part of Set-Cookie is the pair
    .map((cookie) => cookie.split(";")[0]!);
  // punctuation: code, a Cookie header separates its pairs with a semicolon
  return pairs.join("; ");
}

/** Starts at `path` and returns what GitHub was told, with the cookies the
 * browser would bring back to the callback. */
async function begin(app: App, path: string, cookie = "") {
  const response = await send(app, path, cookie);
  assert.equal(response.status, 303, `GET ${path} redirects to GitHub`);
  const authorize = new URL(response.headers.get("location") ?? "");
  assert.equal(authorize.hostname, "github.com");
  return {
    redirectUri: authorize.searchParams.get("redirect_uri"),
    state: authorize.searchParams.get("state") ?? "",
    cookie: [cookie, cookiesOf(response)]
      .filter(Boolean)
      // punctuation: code, a Cookie header separates its pairs with a semicolon
      .join("; "),
  };
}

/** Comes back from GitHub with a code. */
async function finish(app: App, started: { state: string; cookie: string }) {
  const query = new URLSearchParams({ code: "code", state: started.state });
  return await send(app, `/auth/github/callback?${query}`, started.cookie);
}

test("behind a trusted proxy the sign-in redirect names the https callback", async () => {
  await withApp(true, async (app) => {
    const started = await begin(app, "/auth/github");
    assert.equal(started.redirectUri, PUBLIC_CALLBACK);
  });
});

test("behind a trusted proxy the sign-in's token exchange sends the https callback", async () => {
  await withApp(true, async (app) => {
    const response = await finish(app, await begin(app, "/auth/github"));
    assert.equal(response.status, 303);
    assert.match(cookiesOf(response), /(^|\s)cm=/, "signed in");
    assert.deepEqual(exchanged, [PUBLIC_CALLBACK]);
  });
});

test("without trustProxy the forwarded headers do not change the callback", async () => {
  await withApp(false, async (app) => {
    const started = await begin(app, "/auth/github");
    assert.equal(started.redirectUri, `${INNER}/auth/github/callback`);
    await finish(app, started);
    assert.deepEqual(exchanged, [`${INNER}/auth/github/callback`]);
  });
});

test("behind a trusted proxy account linking uses the https callback", async () => {
  await withApp(true, async (app) => {
    const signedIn = await send(app, "/api/login", "", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const started = await begin(app, "/auth/github/link", cookiesOf(signedIn));
    assert.equal(started.redirectUri, PUBLIC_CALLBACK);
    await finish(app, started);
    assert.deepEqual(exchanged, [PUBLIC_CALLBACK]);
  });
});
