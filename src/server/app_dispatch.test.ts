/** Pins what `createApp` answers, step by step: the status, every header and
 * the whole body, in the order the steps are asked. The expected answers are
 * in `app_dispatch.expected.json`. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { createApp, type App, type AppDeps } from "./app.ts";
import { withSecurityHeaders as secured } from "./security_headers.ts";
import { notFoundFocus } from "./pages/layout.ts";
import { handlePageRequest } from "./pages/router.ts";
import { memoryPasswordStore } from "./auth.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { VERSION } from "../version.ts";

isolateTestFile();

const PASSWORD = "correct-horse";
const EXPECTED = new URL("./app_dispatch.expected.json", import.meta.url);
const CSRF = { "x-requested-with": "co-maintainer" };

type Sent = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  from?: string;
};

function send(app: App, path: string, sent: Sent = {}) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: sent.method ?? "GET",
      headers: sent.headers,
      body: sent.body,
    }),
    sent.from,
  );
}

/** The answer as text, with what differs on every run replaced. */
async function answer(response: Response): Promise<unknown> {
  // Each header is split into its parts, so the expected file holds no
  // semicolon, which the punctuation check refuses in a JSON string.
  const headers = [...response.headers].map(([name, value]) => [
    name,
    ...value.replace(/cm=[^;]+/, "cm=<token>").split(/;/),
  ]);
  const body = (await response.text())
    .replace(/"requestId":"[^"]+"/g, '"requestId":"<id>"')
    .replace(/"token":"[^"]+"/g, '"token":"<token>"')
    .replace(/"expiresAt":("[^"]+"|\d+)/g, '"expiresAt":"<time>"')
    .replaceAll(`"version":"${VERSION}"`, '"version":"<version>"')
    .replaceAll(`"running":"${VERSION}"`, '"running":"<version>"')
    .replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z)?/g, "<date>");
  return { status: response.status, headers, body };
}

async function signIn(app: App, headers: Record<string, string> = {}) {
  const response = await send(app, "/api/login", {
    method: "POST",
    headers: { ...CSRF, ...headers },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const seen = await answer(response.clone());
  const { token } = (await response.json()) as { token: string };
  return { seen, auth: { authorization: `Bearer ${token}` } };
}

async function withApp(
  deps: Partial<AppDeps>,
  fn: (app: App) => Promise<void>,
): Promise<void> {
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  try {
    await openAppDb();
    await fn(createApp({ password: PASSWORD, ...deps }));
  } finally {
    await closeAppDb();
  }
}

test("every step answers as before, in the same order", async () => {
  const seen: Record<string, unknown> = {};
  const record = async (app: App, name: string, path: string, sent?: Sent) => {
    assert.ok(!(name in seen), `two answers named ${name}`);
    seen[name] = await answer(await send(app, path, sent));
  };

  await withApp({}, async (app) => {
    const post = { method: "POST" };
    const html = { headers: { accept: "text/html" } };
    await record(app, "health", "/api/health");
    await record(app, "health with POST", "/api/health", post);
    await record(app, "webhook, no CSRF header", "/github/webhook", post);
    await record(app, "webhook with GET", "/github/webhook");
    await record(app, "not found, JSON", "/nothing");
    await record(
      app,
      "remote handshake, no CSRF",
      "/api/remote/handshake",
      post,
    );
    await record(app, "remote unknown", "/api/remote/nothing");
    await record(app, "no CSRF, before the session", "/api/logout", post);
    await record(app, "no session", "/api/me", { headers: CSRF });
    await record(app, "wrong password", "/api/login", {
      ...post,
      headers: CSRF,
      body: '{"password":"nope"}',
    });
    await record(app, "login body is not JSON", "/api/login", {
      ...post,
      headers: CSRF,
      body: "{",
    });

    const session = await signIn(app);
    seen["sign in"] = session.seen;
    const headers = { ...CSRF, ...session.auth };
    const asked: [string, string][] = [
      ["GET", "/api/me"],
      ["DELETE", "/api/account/github"],
      ["GET", "/api/account/mcp-token"],
      ["GET", "/api/users"],
      ["GET", "/api/teams"],
      ["GET", "/api/search?q=zz"],
      ["GET", "/api/jobs"],
      ["GET", "/api/jobs/none"],
      ["GET", "/api/repos"],
      ["GET", "/api/knowledge?repo=a/b"],
      ["GET", "/api/installations"],
      ["GET", "/api/findings/none"],
      ["GET", "/api/extensions/none"],
      ["PUT", "/api/settings/none"],
      ["GET", "/api/activity"],
      ["GET", "/api/analytics"],
      ["GET", "/api/remote-tokens"],
      ["GET", "/api/license"],
      ["GET", "/api/update"],
      ["PUT", "/api/whats-new"],
      ["GET", "/api/nothing"],
      ["POST", "/api/logout"],
      ["GET", "/api/me?after=logout"],
    ];
    for (const [method, path] of asked) {
      await record(app, `${method} ${path}`, path, { method, headers });
    }

    // The HTML answer and the page routes are passed through as they are.
    assert.deepEqual(
      await answer(await send(app, "/nothing", html)),
      await answer(secured(notFoundFocus())),
    );
    const page = new Request("http://localhost/login");
    const direct = await handlePageRequest(
      page,
      {
        passwordStore: memoryPasswordStore(PASSWORD),
        secureCookie: false,
      },
      "unknown",
    );
    assert.ok(direct);
    assert.deepEqual(
      await answer(await send(app, "/login")),
      await answer(secured(direct)),
    );
  });

  await withApp({ inject500: true }, async (app) => {
    const session = await signIn(app);
    seen["inject500 sign in"] = session.seen;
    const headers = { ...CSRF, ...session.auth };
    await record(app, "inject500, a read", "/api/me", { headers });
    await record(app, "inject500, a change", "/api/logout", {
      method: "POST",
      headers,
    });
  });

  await withApp({ trustProxy: true }, async (app) => {
    const session = await signIn(app, { "x-forwarded-proto": "https" });
    seen["sign in behind an https proxy"] = session.seen;
  });

  if (getEnv("WRITE_EXPECTED")) {
    writeFileSync(EXPECTED, `${JSON.stringify(seen, null, 2)}\n`);
  }
  assert.deepEqual(seen, JSON.parse(readFileSync(EXPECTED, "utf8")));
});
