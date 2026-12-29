/** With the `rbac` module a user who is not an admin can only add a companion
 * repository they can see, since a review reads companions with the App
 * installation. Names already stored stay, and everything else about the
 * `companions` setting works as before. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, type App } from "./app.ts";
import { createSession } from "./auth.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo, getRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

isolateTestFile();

const PASSWORD = "companion-visibility-test";
const DAY = 86_400_000;
const PROMPT = "Read the API contract first.";

/** The team's repository, another one the lead sees, one they cannot see and
 * one that does not exist. */
const TEAM = "acme/web";
const SEEN = "acme/web2";
const HIDDEN = "acme/secret";
const NOWHERE = "acme/nothing";
const VISIBLE = new Set([TEAM, SEEN]);

type Who = "admin" | "member" | "lead";

type Patch = (
  who: Who,
  body: Record<string, unknown>,
) => Promise<{ status: number; text: string }>;

function request(
  app: App,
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

function addUser(login: string): number {
  const row = getAppDb()
    .prepare(
      `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, 0, ?) RETURNING id`,
    )
    .get(login, new Date().toISOString()) as { id: number };
  return row.id;
}

/** `mia` is a Member, `lee` leads the team that holds `TEAM`. */
function addTeam(): void {
  addUser("mia");
  const lead = addUser("lee");
  const db = getAppDb();
  const team = db
    .prepare(`INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`)
    .get("core", new Date().toISOString()) as { id: number };
  db.prepare(
    `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
  ).run(team.id, TEAM);
  db.prepare(
    `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, 'lead')`,
  ).run(team.id, String(lead));
}

/** A dashboard with a license holding `modules`, or none at all. */
async function withServer(
  modules: string[] | undefined,
  fn: (patch: Patch) => Promise<void>,
  /** Leaves `sees` out, so the server answers it the way it does in use. */
  github = false,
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
      const app = createApp({
        password: PASSWORD,
        licenseKeys: signer.keys,
        ...(github
          ? {}
          : {
              sees: (_user: unknown, repo: string) =>
                VISIBLE.has(repo.toLowerCase()),
            }),
      });
      const login = await request(app, undefined, "POST", "/api/login", {
        password: PASSWORD,
      });
      const admin = (await login.json()).token as string;
      if (modules) {
        const now = Date.now();
        const file = signer.sign({
          install_id: readInstallId(getAppDb()),
          modules,
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        });
        const loaded = await request(app, admin, "POST", "/api/license", {
          text: file,
        });
        assert.equal(loaded.status, 200, await loaded.text());
      }
      // Only the module makes users. What a server that lost it does with
      // them is in `license_drop.test.ts`.
      if (modules?.includes("rbac")) addTeam();
      const tokens: Record<Who, string> = {
        admin,
        member: (await createSession("mia")).token,
        lead: (await createSession("lee")).token,
      };
      await fn(async (who, body) => {
        const response = await request(
          app,
          tokens[who],
          "PATCH",
          `/api/repos/${TEAM}`,
          body,
        );
        return { status: response.status, text: await response.text() };
      });
    } finally {
      await closeAppDb();
    }
  });
}

/** The stored companions of the team's repository. */
function stored(): string[] {
  return readConfig().repos?.[TEAM]?.companions ?? [];
}

async function saved(
  patch: Patch,
  who: Who,
  body: Record<string, unknown>,
): Promise<void> {
  const answer = await patch(who, body);
  assert.equal(answer.status, 200, `${JSON.stringify(body)}: ${answer.text}`);
}

/** The lead is refused for `named`, and nothing is written. Returns the
 * message. */
async function refused(
  patch: Patch,
  body: Record<string, unknown>,
  named: string,
): Promise<string> {
  const written = () => ({
    config: JSON.stringify(readConfig()),
    repo: getRepo(TEAM),
  });
  const before = written();
  const answer = await patch("lead", body);
  assert.equal(answer.status, 403, `${JSON.stringify(body)}: ${answer.text}`);
  const { error } = JSON.parse(answer.text) as {
    error: { code: string; message: string };
  };
  assert.equal(error.code, "companion_not_visible", answer.text);
  assert.ok(error.message.includes(named), `names ${named}: ${error.message}`);
  assert.deepEqual(written(), before, "the refused request wrote something");
  return error.message;
}

test("a Team lead cannot add a companion they cannot see", async () => {
  await withServer(["rbac"], async (patch) => {
    await refused(patch, { companions: HIDDEN }, HIDDEN);
    assert.deepEqual(stored(), []);
  });
});

test("a Team lead adds a companion they can see", async () => {
  await withServer(["rbac"], async (patch) => {
    await saved(patch, "lead", { companions: SEEN });
    assert.deepEqual(stored(), [SEEN]);
  });
});

test("the refusal names the first hidden repository as it was typed", async () => {
  await withServer(["rbac"], async (patch) => {
    const message = await refused(
      patch,
      { companions: `${SEEN}, Acme/Secret, ${NOWHERE}` },
      "Acme/Secret",
    );
    assert.ok(!message.includes(NOWHERE), message);
    assert.deepEqual(stored(), []);
  });
});

test("a refused companion leaves the other fields of the request unsaved", async () => {
  await withServer(["rbac"], async (patch) => {
    const other = { reviewSystemPrompt: PROMPT, reviewScope: "incremental" };
    await refused(patch, { ...other, companions: HIDDEN }, HIDDEN);
    // The same fields are accepted without the hidden name.
    await saved(patch, "lead", { ...other, companions: SEEN });
    assert.equal(readConfig().repos?.[TEAM]?.reviewSystemPrompt, PROMPT);
    assert.equal(getRepo(TEAM)?.review_scope, "incremental");
  });
});

test("a repository that does not exist is refused like a hidden one", async () => {
  await withServer(["rbac"], async (patch) => {
    const hidden = await refused(patch, { companions: HIDDEN }, HIDDEN);
    const nowhere = await refused(patch, { companions: NOWHERE }, NOWHERE);
    assert.equal(
      hidden.replaceAll(HIDDEN, "NAME"),
      nowhere.replaceAll(NOWHERE, "NAME"),
    );
  });
});

test("companions an admin stored stay accepted for a Team lead", async () => {
  await withServer(["rbac"], async (patch) => {
    await saved(patch, "admin", { companions: HIDDEN });
    assert.deepEqual(stored(), [HIDDEN]);
    await saved(patch, "lead", {
      companions: HIDDEN,
      reviewSystemPrompt: PROMPT,
    });
    await saved(patch, "lead", { companions: `${HIDDEN}, ${SEEN}` });
    assert.deepEqual(stored(), [HIDDEN, SEEN]);
    // A stored name in other letter case is the same repository.
    await saved(patch, "lead", { companions: `Acme/Secret, ${SEEN}` });
    await refused(
      patch,
      { companions: `${HIDDEN}, ${SEEN}, ${NOWHERE}` },
      NOWHERE,
    );
  });
});

test("a Team lead can always remove companions", async () => {
  await withServer(["rbac"], async (patch) => {
    for (const [companions, left] of [
      [HIDDEN, [HIDDEN]],
      [null, []],
      ["", []],
    ] as const) {
      await saved(patch, "admin", { companions: `${HIDDEN}, ${SEEN}` });
      await saved(patch, "lead", { companions });
      assert.deepEqual(stored(), [...left], JSON.stringify(companions));
    }
    // Once removed, the hidden name is a new one again.
    await refused(patch, { companions: HIDDEN }, HIDDEN);
  });
});

test("a badly formed list is still answered 422 before visibility", async () => {
  await withServer(["rbac"], async (patch) => {
    // The control: the well formed hidden name alone is a 403.
    await refused(patch, { companions: HIDDEN }, HIDDEN);
    const answer = await patch("lead", {
      companions: `${HIDDEN}, not-a-repository`,
    });
    assert.equal(answer.status, 422, answer.text);
    assert.equal(JSON.parse(answer.text).error.code, "invalid_companions");
    assert.deepEqual(stored(), []);
  });
});

test("an admin, and a server that never had the rbac module, save any name", async () => {
  await withServer(["rbac"], async (patch) => {
    await saved(patch, "admin", { companions: HIDDEN });
    assert.deepEqual(stored(), [HIDDEN]);
  });
  for (const modules of [undefined, ["sso"]]) {
    await withServer(modules, async (patch) => {
      await saved(patch, "member", { companions: HIDDEN });
      assert.deepEqual(stored(), [HIDDEN]);
    });
  }
});

test("the check follows what GitHub shows the signed in user", async (t) => {
  // No linked account: the lead sees the public repositories of the server.
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.toLowerCase().includes(HIDDEN)
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({ private: false, visibility: "public" });
  });
  await withServer(
    ["rbac"],
    async (patch) => {
      await refused(patch, { companions: HIDDEN }, HIDDEN);
      await saved(patch, "lead", { companions: SEEN });
      assert.deepEqual(stored(), [SEEN]);
    },
    true,
  );
});
