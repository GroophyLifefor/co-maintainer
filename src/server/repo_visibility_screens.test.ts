/** Two screens of a user who is not an admin: the queued setups on Activity
 * name only visible repositories, and opening the Repositories list says that
 * GitHub is being asked. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { writeUserConfig } from "../config.ts";
import { linkGithub } from "../services/github_account.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { insertJob } from "../store/jobs.ts";
import { activateRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";

isolateTestFile();

const CHECKING = "Checking your GitHub access...";
const DAY = 86_400_000;

let failing = false;
let userReads = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(new Request(input).url).pathname;
  if (path === "/user/installations") {
    userReads++;
    if (failing) return new Response("down", { status: 502 });
    return Response.json({ installations: [{ id: 9 }] });
  }
  if (path === "/user/installations/9/repositories") {
    return Response.json({ repositories: [{ full_name: "acme/shared" }] });
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

type Get = (
  path: string,
  headers?: Record<string, string>,
) => Promise<{ status: number; body: string }>;

/** A server with the `rbac` module and the linked user `mia`, who has access
 * to `acme/shared` and not to `acme/secret`. */
async function asMember(fn: (get: Get) => Promise<void>): Promise<void> {
  failing = false;
  userReads = 0;
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({ ai: "none" });
      const signer = makeTestSigner();
      const app = createApp({ password: "pw", licenseKeys: signer.keys });
      const call = (path: string, init: RequestInit) =>
        app.fetch(new Request(`http://localhost${path}`, init));
      const json = {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      };
      const login = await call("/api/login", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ password: "pw" }),
      });
      const now = Date.now();
      const loaded = await call("/api/license", {
        method: "POST",
        headers: {
          ...json,
          authorization: `Bearer ${(await login.json()).token}`,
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
      const user = getAppDb()
        .prepare(
          `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (1001, 'mia', 0, ?) RETURNING id`,
        )
        .get(iso(now)) as { id: number };
      await linkGithub(
        user.id,
        { id: 1001, login: "mia" },
        { accessToken: "user-token" },
      );
      for (const repo of ["acme/shared", "acme/secret"]) activateRepo(repo, 9);
      const token = (await createSession("mia")).token;
      await fn(async (path, headers) => {
        const response = await call(path, {
          headers: {
            authorization: `Bearer ${token}`,
            accept: "text/html",
            ...headers,
          },
        });
        return { status: response.status, body: await response.text() };
      });
    } finally {
      await closeAppDb();
    }
  });
}

test("Queued setups name only the repositories the user can see", async () => {
  await asMember(async (get) => {
    for (const repo of ["acme/secret", "acme/shared"]) {
      insertJob({ id: `init-${repo.slice(5)}`, type: "init", repo });
    }
    for (const query of ["", "?state=failed", "?state=running", "?q=acme"]) {
      const page = await get(`/activity${query}`);
      assert.equal(page.status, 200, query);
      assert.ok(!page.body.includes("acme/secret"), `secret on ${query}`);
      assert.ok(!page.body.includes("init-secret"), `its job on ${query}`);
      assert.ok(page.body.includes("/activity/init-shared"), query);
    }
  });
});

for (const [kind, headers] of [
  ["over HTTPS", { "sec-fetch-mode": "navigate" }],
  ["over plain HTTP", { "upgrade-insecure-requests": "1" }],
] as const) {
  test(`opening the list ${kind} says GitHub is being asked, once`, async () => {
    await asMember(async (get) => {
      const waiting = await get("/", headers);
      assert.equal(waiting.status, 200);
      assert.ok(waiting.body.includes(CHECKING));
      assert.ok(!waiting.body.includes("acme/"));

      // What the waiting page asks, then its reload.
      assert.ok((await get("/")).body.includes("acme/shared"));
      const list = await get("/", headers);
      assert.ok(list.body.includes("acme/shared"));
      assert.ok(!list.body.includes(CHECKING));
      assert.equal(userReads, 1);
    });
  });
}

test("after a failed read the list answers instead of waiting again", async () => {
  await asMember(async (get) => {
    failing = true;
    const headers = { "sec-fetch-mode": "navigate" };
    assert.ok((await get("/", headers)).body.includes(CHECKING));
    await get("/");
    const list = await get("/", headers);
    assert.ok(!list.body.includes(CHECKING));
    assert.ok(list.body.includes("Could not check your access on GitHub."));
  });
});
