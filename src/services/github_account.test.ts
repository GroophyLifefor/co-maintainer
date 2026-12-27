/** What the refresh timer relies on: every due link is refreshed without a
 * page being opened, and an error that says nothing about the link keeps it. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  currentLink,
  type RefreshResult,
  refreshDueLinks,
  saveLink,
} from "../../ee/rbac/github_link.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { writeUserConfig } from "../config.ts";
import { createApp } from "../server/app.ts";
import { tokenKey } from "../store/secret_key.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv } from "../testing/runtime.ts";
import { startGithubLinkRefresh } from "./github_account.ts";

const root = isolateTestFile();

test("due links are refreshed, and a failed request keeps the link", async () => {
  setEnv("CM_APP_DB", join(root, "app.db"));
  await openAppDb();
  try {
    getAppDb()
      .prepare(`INSERT INTO users (id, created_at) VALUES (1, ?), (2, ?)`)
      .run("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const key = await tokenKey();
    const due = { accessToken: "a1", expiresIn: 60, refreshToken: "r-due" };
    saveLink(1, { id: 11, login: "due" }, due, key);
    const fresh = { ...due, expiresIn: 8 * 3600, refreshToken: "r-fresh" };
    saveLink(2, { id: 22, login: "fresh" }, fresh, key);

    const asked: string[] = [];
    const answer = (result: RefreshResult) => async (token: string) => {
      asked.push(token);
      return result;
    };
    await refreshDueLinks(key, answer({ kind: "failed" }));
    assert.deepEqual(asked, ["r-due"]);
    assert.equal((await currentLink(1, key, undefined)).state, "linked");

    await refreshDueLinks(key, answer({ kind: "rejected" }));
    assert.equal((await currentLink(1, key, undefined)).state, "expired");
    assert.equal((await currentLink(2, key, undefined)).state, "linked");
  } finally {
    await closeAppDb();
  }
});

test("stopping the timer waits for the refresh under way", async () => {
  setEnv("CM_APP_DB", join(root, "stop.db"));
  await openAppDb();
  const realFetch = globalThis.fetch;
  try {
    await writeUserConfig({
      githubOAuthClientId: "client-id",
      githubOAuthClientSecret: "client-secret",
    });
    const signer = makeTestSigner();
    const app = createApp({ password: "pw", licenseKeys: signer.keys });
    const headers = {
      "content-type": "application/json",
      "x-requested-with": "co-maintainer",
    };
    const signedIn = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "pw" }),
      }),
    );
    const now = Date.now();
    const day = 86_400_000;
    const loaded = await app.fetch(
      new Request("http://localhost/api/license", {
        method: "POST",
        headers: {
          ...headers,
          // punctuation: code, the first part of Set-Cookie is the pair
          cookie: signedIn.headers.getSetCookie()[0]!.split(";")[0]!,
        },
        body: JSON.stringify({
          text: signer.sign({
            install_id: readInstallId(getAppDb()),
            modules: ["rbac"],
            issued_at: iso(now - day),
            not_before: iso(now - day),
            expires_at: iso(now + 200 * day),
          }),
        }),
      }),
    );
    assert.equal(loaded.status, 200);
    getAppDb()
      .prepare(`INSERT OR IGNORE INTO users (id, created_at) VALUES (1, ?)`)
      .run(iso(now));
    const key = await tokenKey();
    const due = { accessToken: "a1", expiresIn: 60, refreshToken: "r1" };
    saveLink(1, { id: 11, login: "due" }, due, key);

    let asked = () => {};
    let answer = (_response: Response) => {};
    const requested = new Promise<void>((done) => (asked = done));
    const reply = new Promise<Response>((done) => (answer = done));
    globalThis.fetch = (() => {
      asked();
      return reply;
    }) as typeof fetch;

    const stop = startGithubLinkRefresh(signer.keys);
    await requested;
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await new Promise((done) => setImmediate(done));
    assert.equal(stopped, false);

    answer(Response.json({ error: "bad_refresh_token" }));
    await stopping;
    assert.equal((await currentLink(1, key, undefined)).state, "expired");
  } finally {
    globalThis.fetch = realFetch;
    await closeAppDb();
  }
});
