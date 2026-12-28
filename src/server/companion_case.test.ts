/** The companion check of a Team lead on the path the server takes in use,
 * where GitHub answers who sees what: GitHub names are not case sensitive, and
 * a repository not added to this server is refused with a message that says
 * so. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

isolateTestFile();

const PASSWORD = "companion-case-test";
const DAY = 86_400_000;
const TEAM = "acme/web";
const SEEN = "acme/web2";
const HIDDEN = "acme/secret";
/** Public on GitHub, but not added to this server. */
const NOT_ADDED = "acme/notadded";
const NOWHERE = "acme/nothing";

type Answer = { status: number; code?: string; message?: string };

function call(
  app: ReturnType<typeof createApp>,
  token: string | undefined,
  method: string,
  path: string,
  body: unknown,
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

/** GitHub: every repository is public except `HIDDEN` and `NOWHERE`. */
function mockGithub(t: TestContext): void {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = (
      input instanceof Request ? input.url : String(input)
    ).toLowerCase();
    return url.includes(HIDDEN) || url.includes(NOWHERE)
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({ private: false, visibility: "public" });
  });
}

/** A server with the `rbac` module where `lee` leads the team of `TEAM`. */
async function asLead(
  fn: (patch: (companions: string) => Promise<Answer>) => Promise<void>,
): Promise<void> {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({
        auth: "gh",
        ai: "openrouter",
        token: "server-key",
        highModel: "config/high",
        lowModel: "config/low",
      });
      for (const repo of [TEAM, SEEN, HIDDEN]) activateRepo(repo, 9);
      const signer = makeTestSigner();
      const app = createApp({ password: PASSWORD, licenseKeys: signer.keys });
      const login = await call(app, undefined, "POST", "/api/login", {
        password: PASSWORD,
      });
      const admin = (await login.json()).token as string;
      const now = Date.now();
      const loaded = await call(app, admin, "POST", "/api/license", {
        text: signer.sign({
          install_id: readInstallId(getAppDb()),
          modules: ["rbac"],
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        }),
      });
      assert.equal(loaded.status, 200, await loaded.text());
      const db = getAppDb();
      const lead = db
        .prepare(
          `INSERT INTO users (github_login, is_admin, created_at) VALUES ('lee', 0, ?) RETURNING id`,
        )
        .get(new Date().toISOString()) as { id: number };
      const team = db
        .prepare(
          `INSERT INTO teams (name, created_at) VALUES ('core', ?) RETURNING id`,
        )
        .get(new Date().toISOString()) as { id: number };
      db.prepare(
        `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
      ).run(team.id, TEAM);
      db.prepare(
        `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, 'lead')`,
      ).run(team.id, String(lead.id));
      const token = (await createSession("lee")).token;
      await fn(async (companions) => {
        const response = await call(app, token, "PATCH", `/api/repos/${TEAM}`, {
          companions,
        });
        const text = await response.text();
        const error = response.ok
          ? undefined
          : (JSON.parse(text) as { error: { code: string; message: string } })
              .error;
        return {
          status: response.status,
          code: error?.code,
          message: error?.message,
        };
      });
    } finally {
      await closeAppDb();
    }
  });
}

function stored(): string[] {
  return readConfig().repos?.[TEAM]?.companions ?? [];
}

test("a repository the lead sees is accepted in any letter case", async (t) => {
  mockGithub(t);
  await asLead(async (patch) => {
    for (const typed of [SEEN, "Acme/Web2", "ACME/WEB2"]) {
      const answer = await patch(typed);
      assert.equal(answer.status, 200, `${typed}: ${answer.message}`);
      assert.equal(stored().length, 1, typed);
      assert.equal(stored()[0]!.toLowerCase(), SEEN, typed);
      assert.equal((await patch("")).status, 200);
    }
  });
});

test("a hidden repository is refused in any letter case, named as typed", async (t) => {
  mockGithub(t);
  await asLead(async (patch) => {
    for (const typed of [HIDDEN, "Acme/Secret", "ACME/SECRET"]) {
      const answer = await patch(typed);
      assert.equal(answer.status, 403, typed);
      assert.equal(answer.code, "companion_not_visible");
      assert.ok(answer.message!.includes(typed), answer.message);
      assert.deepEqual(stored(), []);
    }
  });
});

test("a repository not added to this server is refused, and the message says so", async (t) => {
  mockGithub(t);
  await asLead(async (patch) => {
    const messages = [];
    for (const name of [NOT_ADDED, HIDDEN, NOWHERE]) {
      const answer = await patch(name);
      assert.equal(answer.status, 403, name);
      assert.equal(answer.code, "companion_not_visible");
      assert.match(answer.message!, /added to this server/);
      messages.push(answer.message!.replaceAll(name, "NAME"));
    }
    // Hidden, missing and not added read the same.
    assert.equal(new Set(messages).size, 1, messages.join("\n"));
    assert.deepEqual(stored(), []);
  });
});
