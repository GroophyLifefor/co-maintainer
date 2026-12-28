/** Settings, Teams: an admin makes teams and gives each one repositories and
 * people.
 *
 * What these tests expect of the server, with the `rbac` module:
 *
 * - `GET /settings/teams` is the list and `GET /settings/teams/:id` one team.
 * - `POST /api/teams` with `{ name }` makes a team.
 * - `DELETE /api/teams/:id` deletes it.
 * - `POST /api/teams/:id/repos` with `{ kind, value }` adds a repository
 *   (`one`, "owner/name") or all of an organization (`org`, "owner").
 * - `POST /api/teams/:id/people` with `{ user, role }` adds a user.
 * - `PATCH /api/teams/:id/people/:user` with `{ role }` changes the role.
 * - `DELETE /api/teams/:id/people/:user` takes the person out of the team.
 *
 * `:id` is the row in `teams`, `:user` and `user` the row in `users`, and
 * `role` is "lead" or "member". The rows are the ones `can()` reads. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "./app.ts";
import { createSession } from "./auth.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

isolateTestFile();

const PASSWORD = "teams-admin-test";
const DAY = 86_400_000;
const REFUSAL = "Your role does not allow this.";
const EMPTY =
  "No teams yet. Without a team nobody but an admin can change a repository.";
const CRON = "0 3 * * *";

const WIDGETS = "acme/widgets";
const GADGETS = "acme/gadgets";

type Answer = { status: number; text: string };
type Call = (method: string, path: string, body?: unknown) => Promise<Answer>;

type Person = { id: number; call: Call };

type Server = {
  admin: Call;
  /** Adds a listed user who is not an admin, already signed in. */
  person(login: string): Promise<Person>;
};

function request(
  app: App,
  token: string | undefined,
  method: string,
  path: string,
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

function caller(app: App, token: string): Call {
  return async (method, path, body) => {
    const response = await request(app, token, method, path, body);
    return { status: response.status, text: await response.text() };
  };
}

/** A dashboard with the `rbac` module, where every user sees every
 * repository. */
async function withServer(
  repos: string[],
  fn: (server: Server) => Promise<void>,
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
      for (const repo of repos) activateRepo(repo, 9);
      const signer = makeTestSigner();
      const app = createApp({
        password: PASSWORD,
        licenseKeys: signer.keys,
        sees: () => true,
      });
      const login = await request(app, undefined, "POST", "/api/login", {
        password: PASSWORD,
      });
      const admin = caller(app, (await login.json()).token as string);
      const now = Date.now();
      const loaded = await admin("POST", "/api/license", {
        text: signer.sign({
          install_id: readInstallId(getAppDb()),
          modules: ["rbac", "audit"],
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        }),
      });
      assert.equal(loaded.status, 200, loaded.text);
      await fn({
        admin,
        async person(name) {
          const row = getAppDb()
            .prepare(
              `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, 0, ?) RETURNING id`,
            )
            .get(name, new Date().toISOString()) as { id: number };
          const session = await createSession(name);
          return { id: row.id, call: caller(app, session.token) };
        },
      });
    } finally {
      await closeAppDb();
    }
  });
}

async function ok(
  call: Call,
  method: string,
  path: string,
  body?: unknown,
): Promise<string> {
  const answer = await call(method, path, body);
  assert.ok(
    answer.status >= 200 && answer.status < 300,
    `${method} ${path} answered ${answer.status}: ${answer.text}`,
  );
  return answer.text;
}

async function newTeam(admin: Call, name: string): Promise<number> {
  await ok(admin, "POST", "/api/teams", { name });
  const row = getAppDb()
    .prepare(`SELECT id FROM teams WHERE name = ?`)
    .get(name) as { id: number } | undefined;
  assert.ok(row, `the team ${name} is stored`);
  return row.id;
}

const addRepo = (admin: Call, team: number, kind: string, value: string) =>
  ok(admin, "POST", `/api/teams/${team}/repos`, { kind, value });

const addPerson = (admin: Call, team: number, user: number, role: string) =>
  ok(admin, "POST", `/api/teams/${team}/people`, { user, role });

/** Whether this user may change the settings of the repository now. */
async function configures(person: Person, repo: string): Promise<boolean> {
  const answer = await person.call("PATCH", `/api/repos/${repo}`, {
    remakeCron: CRON,
  });
  assert.ok(
    answer.status === 200 || answer.status === 403,
    `PATCH ${repo} answered ${answer.status}: ${answer.text}`,
  );
  return answer.status === 200;
}

function rows(sql: string): unknown[] {
  return getAppDb().prepare(sql).all();
}

/** Everything a team change can write. */
function stored() {
  return {
    teams: rows(`SELECT id, name FROM teams ORDER BY id`),
    repos: rows(`SELECT * FROM team_repos ORDER BY team, kind, value`),
    people: rows(`SELECT * FROM team_sources ORDER BY team, kind, value`),
  };
}

test("the list says so when there is no team, then shows the new one", async () => {
  await withServer([WIDGETS], async ({ admin }) => {
    const empty = await admin("GET", "/settings/teams");
    assert.equal(empty.status, 200, empty.text);
    assert.ok(empty.text.includes(EMPTY), "the empty list says why it matters");
    assert.ok(
      (await ok(admin, "GET", "/")).includes('href="/settings/teams"'),
      "an admin has the Teams menu",
    );

    const team = await newTeam(admin, "platform-crew");
    const list = await ok(admin, "GET", "/settings/teams");
    assert.ok(list.includes("platform-crew"), "the team is listed");
    assert.ok(!list.includes(EMPTY));
    const page = await ok(admin, "GET", `/settings/teams/${team}`);
    assert.ok(page.includes("platform-crew"), "the team has its own page");
  });
});

test("an organization row covers repositories added to the server later", async () => {
  const twelve = Array.from({ length: 12 }, (_, i) => `acme/repo-${i + 1}`);
  await withServer([...twelve, "acme-labs/tool"], async (server) => {
    const { admin } = server;
    const team = await newTeam(admin, "core");
    const lee = await server.person("lee");
    await addPerson(admin, team, lee.id, "lead");
    await addRepo(admin, team, "org", "acme");

    const before = await ok(admin, "GET", `/settings/teams/${team}`);
    assert.ok(before.includes("All repositories in acme (12)"), "12 now");

    activateRepo("acme/later", 9);

    const after = await ok(admin, "GET", `/settings/teams/${team}`);
    assert.ok(after.includes("All repositories in acme (13)"), "13 later");
    assert.equal(await configures(lee, "acme/later"), true);
    assert.equal(readConfig().repos?.["acme/later"]?.remakeCron, CRON);
    assert.equal(
      await configures(lee, "acme-labs/tool"),
      false,
      "another organization is not covered",
    );
  });
});

test("only repositories and organizations on the server can be added", async () => {
  await withServer([WIDGETS], async ({ admin }) => {
    const team = await newTeam(admin, "core");
    const refused: [string, string][] = [
      ["one", "acme/nothing"],
      ["one", "stranger/widgets"],
      ["one", "acme"],
      ["one", ""],
      ["org", "stranger"],
      ["org", "acm"],
      ["org", WIDGETS],
      ["org", "*"],
      ["all", "acme"],
    ];
    for (const [kind, value] of refused) {
      const answer = await admin("POST", `/api/teams/${team}/repos`, {
        kind,
        value,
      });
      assert.ok(
        answer.status >= 400 && answer.status < 500,
        `${kind} "${value}" answered ${answer.status}: ${answer.text}`,
      );
      assert.deepEqual(stored().repos, [], `${kind} "${value}" was stored`);
    }
    await addRepo(admin, team, "one", WIDGETS);
    await addRepo(admin, team, "org", "acme");
    assert.equal(stored().repos.length, 2);
  });
});

test("the Lead select and [remove] take effect on the next request", async () => {
  await withServer([WIDGETS, GADGETS], async (server) => {
    const { admin } = server;
    const team = await newTeam(admin, "core");
    await addRepo(admin, team, "one", WIDGETS);
    const mia = await server.person("mia");
    await addPerson(admin, team, mia.id, "member");
    const path = `/api/teams/${team}/people/${mia.id}`;
    assert.equal(await configures(mia, WIDGETS), false, "a Member");

    await ok(admin, "PATCH", path, { role: "lead" });
    assert.equal(await configures(mia, WIDGETS), true, "a Lead");
    assert.equal(await configures(mia, GADGETS), false, "outside the team");

    await ok(admin, "PATCH", path, { role: "member" });
    assert.equal(await configures(mia, WIDGETS), false, "a Member again");

    await ok(admin, "PATCH", path, { role: "lead" });
    await ok(admin, "DELETE", path);
    assert.equal(await configures(mia, WIDGETS), false, "out of the team");
    assert.deepEqual(stored().people, []);
  });
});

test("deleting a team keeps its users and repositories and ends the lead's right", async () => {
  await withServer([WIDGETS], async (server) => {
    const { admin } = server;
    const team = await newTeam(admin, "core");
    await addRepo(admin, team, "one", WIDGETS);
    const lee = await server.person("lee");
    await addPerson(admin, team, lee.id, "lead");
    assert.equal(await configures(lee, WIDGETS), true);

    const users = () => rows(`SELECT id, github_login, is_admin FROM users`);
    const repos = () => rows(`SELECT full_name, active FROM repos`);
    const before = { users: users(), repos: repos() };

    await ok(admin, "DELETE", `/api/teams/${team}`);

    assert.deepEqual({ users: users(), repos: repos() }, before);
    assert.deepEqual(stored(), { teams: [], repos: [], people: [] });
    assert.equal(await configures(lee, WIDGETS), false);
    assert.equal(
      (await lee.call("GET", `/api/repos/${WIDGETS}`)).status,
      200,
      "still a user who sees the repository",
    );
  });
});

test("a repository in two teams is configured by the leads of both", async () => {
  await withServer([WIDGETS, GADGETS], async (server) => {
    const { admin } = server;
    const first = await newTeam(admin, "first");
    const second = await newTeam(admin, "second");
    const lee = await server.person("lee");
    const sam = await server.person("sam");
    await addRepo(admin, first, "one", WIDGETS);
    await addRepo(admin, second, "org", "acme");
    await addPerson(admin, first, lee.id, "lead");
    await addPerson(admin, second, sam.id, "lead");
    // One person in two teams.
    await addPerson(admin, second, lee.id, "member");

    assert.equal(await configures(lee, WIDGETS), true);
    assert.equal(await configures(sam, WIDGETS), true);
    assert.equal(
      await configures(lee, GADGETS),
      false,
      "a Member of the second team does not lead its repositories",
    );
  });
});

test("a Member and a Team lead get 403 on every team change an admin owns", async () => {
  await withServer([WIDGETS, GADGETS], async (server) => {
    const { admin } = server;
    const team = await newTeam(admin, "core");
    await addRepo(admin, team, "one", WIDGETS);
    const lee = await server.person("lee");
    const mia = await server.person("mia");
    const sam = await server.person("sam");
    await addPerson(admin, team, lee.id, "lead");
    await addPerson(admin, team, mia.id, "member");

    const owned: [string, string, unknown?][] = [
      ["POST", "/api/teams", { name: "mine" }],
      ["DELETE", `/api/teams/${team}`],
      ["POST", `/api/teams/${team}/repos`, { kind: "one", value: GADGETS }],
      ["POST", `/api/teams/${team}/repos`, { kind: "org", value: "acme" }],
      ["PATCH", `/api/teams/${team}/people/${mia.id}`, { role: "lead" }],
      ["POST", `/api/teams/${team}/people`, { user: sam.id, role: "lead" }],
    ];
    const asked: [string, Person, [string, string, unknown?][]][] = [
      ["lead", lee, owned],
      [
        "member",
        mia,
        [
          ...owned,
          [
            "POST",
            `/api/teams/${team}/people`,
            { user: sam.id, role: "member" },
          ],
          ["DELETE", `/api/teams/${team}/people/${lee.id}`],
        ],
      ],
    ];
    for (const [who, person, requests] of asked) {
      for (const [method, path, body] of requests) {
        const before = stored();
        const answer = await person.call(method, path, body);
        const label = `${who} ${method} ${path}`;
        assert.equal(answer.status, 403, `${label}: ${answer.text}`);
        assert.equal(JSON.parse(answer.text).error.message, REFUSAL, label);
        assert.deepEqual(stored(), before, `${label} wrote something`);
      }
    }
  });
});

type AuditRow = { actor: string; summary: string };

const auditRows = () =>
  rows(`SELECT actor, summary FROM audit_log ORDER BY id`) as AuditRow[];

test("each team change writes one audit log row", async () => {
  await withServer([WIDGETS], async (server) => {
    const { admin } = server;
    const mia = await server.person("mia");
    const actor = auditRows().at(-1)!.actor;
    async function one(label: string, fn: () => Promise<unknown>) {
      const before = auditRows().length;
      await fn();
      const added = auditRows().slice(before);
      assert.equal(added.length, 1, `${label} writes one row`);
      assert.equal(added[0]!.actor, actor, `${label} names who did it`);
      assert.ok(added[0]!.summary.trim(), `${label} names the action`);
    }

    let team = 0;
    await one("new team", async () => {
      team = await newTeam(admin, "core");
    });
    await one("add a repository", () => addRepo(admin, team, "one", WIDGETS));
    await one("add an organization", () => addRepo(admin, team, "org", "acme"));
    await one("add a person", () => addPerson(admin, team, mia.id, "member"));
    const path = `/api/teams/${team}/people/${mia.id}`;
    await one("make lead", () => ok(admin, "PATCH", path, { role: "lead" }));
    await one("make member", () =>
      ok(admin, "PATCH", path, { role: "member" }),
    );
    await one("remove a person", () => ok(admin, "DELETE", path));
    await one("delete team", () => ok(admin, "DELETE", `/api/teams/${team}`));
  });
});
