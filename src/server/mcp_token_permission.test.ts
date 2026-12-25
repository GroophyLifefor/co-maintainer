/** `mcp:read` is a permission of its own: a remote token made before it
 * existed, and a new review token, do not have it. `GET /api/remote-tokens`
 * reports it as `mcpRead`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, type App } from "./app.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { migrations } from "../store/migrations.ts";
import { Database } from "../store/sqlite.ts";
import { hashRemoteBearerToken } from "../services/remote_tokens.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const PASSWORD = "mcp-permission-test";
const OLD_TOKEN = "cmr_made-before-mcp-read";
/** The migrations of 0.7.61, the last release without `mcp:read`. */
const MIGRATIONS_BEFORE = 29;

/** A database as 0.7.61 left it, holding one remote token. */
async function oldDatabase(path: string): Promise<void> {
  const db = new Database(path);
  for (let index = 0; index < MIGRATIONS_BEFORE; index++) {
    for (const statement of migrations[index]!) db.exec(statement);
  }
  db.exec(`PRAGMA user_version = ${MIGRATIONS_BEFORE}`);
  db.prepare(
    `INSERT INTO remote_tokens (id, name, token_hash, active, created_at)
     VALUES ('old', 'old laptop', ?, 1, '2026-12-01T00:00:00.000Z')`,
  ).run(await hashRemoteBearerToken(OLD_TOKEN));
  db.close();
}

async function withUpgradedServer(
  fn: (app: App, session: string) => Promise<void>,
): Promise<void> {
  const names = ["CM_APP_DB", "CM_CONFIG_PATH"];
  const before = names.map((name) => getEnv(name));
  const path = `${tempDirSync()}/app.db`;
  setEnv("CM_APP_DB", path);
  setEnv("CM_CONFIG_PATH", `${tempDirSync()}/config.json`);
  try {
    await oldDatabase(path);
    await openAppDb();
    await writeUserConfig({ auth: "gh", ai: "none" });
    const app = createApp({ password: PASSWORD });
    const login = await send(app, "POST", "/api/login", undefined, {
      password: PASSWORD,
    });
    await fn(app, (await login.json()).token);
  } finally {
    await closeAppDb();
    names.forEach((name, index) => {
      const value = before[index];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    });
  }
}

function send(
  app: App,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function permissions(
  app: App,
  session: string,
): Promise<Record<string, unknown>> {
  const response = await send(app, "GET", "/api/remote-tokens", session);
  const rows = (await response.json()) as { name: string; mcpRead: unknown }[];
  return Object.fromEntries(rows.map((row) => [row.name, row.mcpRead]));
}

test("a token created before mcp:read existed does not have it", async () => {
  await withUpgradedServer(async (app, session) => {
    assert.deepEqual(await permissions(app, session), { "old laptop": false });
    const on = await send(app, "PUT", "/api/settings", session, {
      coMaintainerMcpAccess: true,
    });
    assert.equal(on.status, 200);
    const response = await send(
      app,
      "GET",
      "/api/remote/mcp/rules?repo=acme/widgets",
      OLD_TOKEN,
    );
    assert.equal(response.status, 403);
  });
});

test("a new token has mcp:read only when it is granted", async () => {
  await withUpgradedServer(async (app, session) => {
    for (const body of [{ name: "review" }, { name: "mcp", mcpRead: true }]) {
      const response = await send(
        app,
        "POST",
        "/api/remote-tokens",
        session,
        body,
      );
      assert.equal(response.status, 201);
    }
    assert.deepEqual(await permissions(app, session), {
      "old laptop": false,
      review: false,
      mcp: true,
    });
  });
});
