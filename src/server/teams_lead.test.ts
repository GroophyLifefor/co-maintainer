/** A Team lead adds and removes Members of their own team, and nothing else.
 *
 * What these tests expect of the server, with the `rbac` module, is the
 * requests of the admin's Teams page, asked by a lead:
 *
 * - `GET /settings/teams` lists the teams the lead leads, and
 *   `GET /settings/teams/:id` is one of them.
 * - `POST /api/teams/:id/people` with `{ user, role: "member" }` adds a
 *   listed user.
 * - `DELETE /api/teams/:id/people/:user` takes a Member out.
 *
 * Every other team or user change of a lead answers 403. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "./app.ts";
import { createSession } from "./auth.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

isolateTestFile();

const PASSWORD = "teams-lead-test";
const DAY = 86_400_000;
const REFUSAL = "Your role does not allow this.";

const WIDGETS = "acme/widgets";
const GADGETS = "acme/gadgets";

type Answer = { status: number; text: string };
type Call = (method: string, path: string, body?: unknown) => Promise<Answer>;

type Person = { id: number; login: string; call: Call };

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
async function withServer(fn: (server: Server) => Promise<void>) {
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
      for (const repo of [WIDGETS, GADGETS]) activateRepo(repo, 9);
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
          return {
            id: row.id,
            login: name,
            call: caller(app, session.token),
          };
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

/** Two teams. `lead` leads the first and is only a Member of the second. */
async function twoTeams(server: Server) {
  const { admin } = server;
  const mine = await newTeam(admin, "platform-crew");
  const theirs = await newTeam(admin, "mobile-crew");
  await ok(admin, "POST", `/api/teams/${mine}/repos`, {
    kind: "one",
    value: WIDGETS,
  });
  const lead = await server.person("lee-lead");
  const coLead = await server.person("cody-colead");
  const member = await server.person("mia-member");
  const outsider = await server.person("nora-newhire");
  const add = (team: number, user: number, role: string) =>
    ok(admin, "POST", `/api/teams/${team}/people`, { user, role });
  await add(mine, lead.id, "lead");
  await add(mine, coLead.id, "lead");
  await add(mine, member.id, "member");
  await add(theirs, lead.id, "member");
  await add(theirs, member.id, "member");
  return { mine, theirs, lead, coLead, member, outsider };
}

function rows(sql: string): unknown[] {
  return getAppDb().prepare(sql).all();
}

/** Everything a team or user change can write. */
function stored() {
  return {
    teams: rows(`SELECT id, name FROM teams ORDER BY id`),
    repos: rows(`SELECT * FROM team_repos ORDER BY team, kind, value`),
    people: rows(`SELECT * FROM team_sources ORDER BY team, kind, value`),
    users: rows(`SELECT id, github_login, is_admin FROM users ORDER BY id`),
  };
}

function roleIn(team: number, user: number): string | undefined {
  const row = getAppDb()
    .prepare(
      `SELECT role FROM team_sources WHERE team = ? AND kind = 'user' AND value = ?`,
    )
    .get(team, String(user)) as { role: string } | undefined;
  return row?.role;
}

async function refused(
  who: Person,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const before = stored();
  const answer = await who.call(method, path, body);
  const label = `${who.login} ${method} ${path} ${JSON.stringify(body ?? "")}`;
  assert.equal(answer.status, 403, `${label}: ${answer.text}`);
  assert.equal(JSON.parse(answer.text).error.message, REFUSAL, label);
  assert.deepEqual(stored(), before, `${label} wrote something`);
}

test("a lead adds a listed user to their team as Member and removes them", async () => {
  await withServer(async (server) => {
    const { mine, lead, outsider } = await twoTeams(server);
    const people = `/api/teams/${mine}/people`;

    await ok(lead.call, "POST", people, { user: outsider.id, role: "member" });
    assert.equal(roleIn(mine, outsider.id), "member");

    await ok(lead.call, "DELETE", `${people}/${outsider.id}`);
    assert.equal(roleIn(mine, outsider.id), undefined);
  });
});

test("a lead cannot add or remove people in a team they do not lead", async () => {
  await withServer(async (server) => {
    const { theirs, lead, member, outsider } = await twoTeams(server);
    const people = `/api/teams/${theirs}/people`;

    await refused(lead, "POST", people, { user: outsider.id, role: "member" });
    await refused(lead, "DELETE", `${people}/${member.id}`);
  });
});

test("a lead cannot make a Lead, remove a Lead, change repositories or teams, or manage users", async () => {
  await withServer(async (server) => {
    const { mine, lead, coLead, member, outsider } = await twoTeams(server);
    const team = `/api/teams/${mine}`;

    // The control: the lead has the one right this is about.
    await ok(lead.call, "DELETE", `${team}/people/${member.id}`);
    await ok(lead.call, "POST", `${team}/people`, {
      user: member.id,
      role: "member",
    });

    await refused(lead, "POST", `${team}/people`, {
      user: outsider.id,
      role: "lead",
    });
    await refused(lead, "PATCH", `${team}/people/${member.id}`, {
      role: "lead",
    });
    await refused(lead, "PATCH", `${team}/people/${coLead.id}`, {
      role: "member",
    });
    await refused(lead, "DELETE", `${team}/people/${coLead.id}`);
    await refused(lead, "POST", `${team}/repos`, {
      kind: "one",
      value: GADGETS,
    });
    await refused(lead, "POST", `${team}/repos`, {
      kind: "org",
      value: "acme",
    });
    await refused(lead, "DELETE", `${team}/repos`, {
      kind: "one",
      value: WIDGETS,
    });
    await refused(lead, "DELETE", team);
    await refused(lead, "POST", "/api/teams", { name: "mine" });
    await refused(lead, "POST", "/api/users", { login: "stranger" });
    await refused(lead, "PATCH", `/api/users/${member.id}`, { admin: true });
  });
});

test("a lead cannot add someone who is not on the Users list", async () => {
  await withServer(async (server) => {
    const { mine, lead, outsider } = await twoTeams(server);
    const people = `/api/teams/${mine}/people`;

    // The control: a listed user is accepted.
    await ok(lead.call, "POST", people, { user: outsider.id, role: "member" });

    for (const body of [
      { user: "stranger", role: "member" },
      { login: "stranger", role: "member" },
      { user: 999_999, role: "member" },
    ]) {
      const before = stored();
      const answer = await lead.call("POST", people, body);
      const label = `${JSON.stringify(body)}: ${answer.status} ${answer.text}`;
      assert.ok(answer.status >= 400 && answer.status < 500, label);
      assert.deepEqual(stored(), before, `${label} wrote something`);
    }
  });
});

test("a Team lead has the Teams menu and sees only the teams they lead", async () => {
  await withServer(async (server) => {
    const { mine, theirs, lead, member } = await twoTeams(server);

    assert.ok(
      (await ok(lead.call, "GET", "/")).includes('href="/settings/teams"'),
      "a lead has the Teams menu",
    );
    assert.ok(
      !(await ok(member.call, "GET", "/")).includes('href="/settings/teams"'),
      "a Member has not",
    );

    const list = await ok(lead.call, "GET", "/settings/teams");
    assert.ok(list.includes(`href="/settings/teams/${mine}"`), "the led team");
    assert.ok(!list.includes("mobile-crew"), "not a team they are only in");
    assert.ok(!list.includes("New team"), "no New team");

    const other = await lead.call("GET", `/settings/teams/${theirs}`);
    assert.ok(
      other.status === 403 || other.status === 404,
      `the other team's page answered ${other.status}`,
    );
    for (const path of ["/settings/teams", `/settings/teams/${mine}`]) {
      assert.equal((await member.call("GET", path)).status, 403, path);
    }
  });
});

test("the lead's team page shows People only, with Add and Remove", async () => {
  await withServer(async (server) => {
    const { admin } = server;
    const { mine, lead, member, outsider } = await twoTeams(server);
    const path = `/settings/teams/${mine}`;
    const heading = /<h[1-6][^>]*>\s*Repositories\s*</;
    const adminOnly: [string, string | RegExp][] = [
      ["the Repositories section", heading],
      ["a repository control", `/api/teams/${mine}/repos`],
      ["the role select", 'data-role-of="'],
      ["a Lead choice", '<option value="lead"'],
      ["Delete team", "Delete team"],
    ];
    const has = (page: string, mark: string | RegExp) =>
      typeof mark === "string" ? page.includes(mark) : mark.test(page);

    const full = await ok(admin, "GET", path);
    for (const [label, mark] of adminOnly) {
      assert.ok(has(full, mark), `the admin's page has ${label}`);
    }

    const page = await ok(lead.call, "GET", path);
    for (const [label, mark] of adminOnly) {
      assert.ok(!has(page, mark), `the lead's page has no ${label}`);
    }
    assert.match(page, /<h[1-6][^>]*>\s*People\s*</);
    assert.ok(page.includes("mia-member"), "the Members are listed");
    assert.ok(
      page.includes(`/api/teams/${mine}/people/${member.id}"`),
      "a Member can be removed",
    );
    assert.ok(page.includes(`/api/teams/${mine}/people"`), "a person is added");
    assert.ok(
      page.includes(`<option value="${outsider.id}"`),
      "a listed user outside the team is offered",
    );
  });
});

type AuditRow = { actor: string; summary: string };

const auditRows = () =>
  rows(`SELECT actor, summary FROM audit_log ORDER BY id`) as AuditRow[];

test("each add and remove by a lead writes one audit log row in their name", async () => {
  await withServer(async (server) => {
    const { mine, lead, outsider } = await twoTeams(server);
    const people = `/api/teams/${mine}/people`;
    async function one(label: string, fn: () => Promise<unknown>) {
      const before = auditRows().length;
      await fn();
      const added = auditRows().slice(before);
      assert.equal(added.length, 1, `${label} writes one row`);
      assert.equal(added[0]!.actor, lead.login, `${label} names the lead`);
      assert.ok(added[0]!.summary.trim(), `${label} names the action`);
    }

    await one("add", () =>
      ok(lead.call, "POST", people, { user: outsider.id, role: "member" }),
    );
    await one("remove", () =>
      ok(lead.call, "DELETE", `${people}/${outsider.id}`),
    );
  });
});
