/** Settings, Roles: who can do what, made from the permission list.
 *
 * What these tests expect:
 *
 * - The page is `GET /settings/roles`, linked from the Settings menu.
 * - Its `<main>` holds one table whose header names the columns `Admin`,
 *   `Team lead` and `Member`, after the column that names the job, and one row
 *   per permission. Heading rows that span columns are allowed.
 * - A cell reads `yes` or `all`, `no`, `own team`,
 *   `own team's repositories` or `accessible`.
 * - The table is made on each request from `PERMISSIONS` and `ROLES`.
 * - The docs build puts the same table in a page under `docs/docs/`.
 *
 * No job label and no row order is expected: a test finds the row of a
 * permission by changing that permission and looking for the cell that moved. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { createCan } from "../../ee/rbac/can.ts";
import {
  PERMISSIONS,
  ROLES,
  type Permission,
  type Reach,
} from "../../ee/rbac/permissions.ts";

isolateTestFile();

const PASSWORD = "roles-page-test";
const DAY = 86_400_000;
const PATH = "/settings/roles";
const COLUMNS = ["admin", "team lead", "member"] as const;
type Column = (typeof COLUMNS)[number];
type Row = { job: string; cells: Record<Column, string> };

const NOTE =
  "Reviews and Sync started by a team lead use the admin's model key. " +
  "Actions on GitHub, such as Dismiss review and PR comment commands, follow GitHub permissions.";

type Who = "admin" | "member" | "lead" | "nobody";
type Get = (
  who: Who,
  path: string,
  method?: string,
) => Promise<{ status: number; text: string }>;

/** A dashboard with a license holding `modules`, or none at all. With the
 * `rbac` module it also has a Member and a team lead. */
async function withServer(
  modules: string[] | undefined,
  fn: (get: Get) => Promise<void>,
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
      const signer = makeTestSigner();
      const app = createApp({
        password: PASSWORD,
        licenseKeys: signer.keys,
        sees: () => true,
      });
      const send = async (
        token: string | undefined,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        const response = await app.fetch(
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
        return { status: response.status, text: await response.text() };
      };
      const login = await send(undefined, "POST", "/api/login", {
        password: PASSWORD,
      });
      const tokens: Record<Who, string | undefined> = {
        admin: JSON.parse(login.text).token as string,
        member: undefined,
        lead: undefined,
        nobody: undefined,
      };
      if (modules) {
        const now = Date.now();
        const loaded = await send(tokens.admin, "POST", "/api/license", {
          text: signer.sign({
            install_id: readInstallId(getAppDb()),
            modules,
            issued_at: iso(now - DAY),
            not_before: iso(now - DAY),
            expires_at: iso(now + 200 * DAY),
          }),
        });
        assert.equal(loaded.status, 200, loaded.text);
      }
      if (modules?.includes("rbac")) {
        const db = getAppDb();
        const add = (login: string) =>
          (
            db
              .prepare(
                `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, 0, ?) RETURNING id`,
              )
              .get(login, new Date().toISOString()) as { id: number }
          ).id;
        add("mia");
        const lead = add("lee");
        const team = db
          .prepare(
            `INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`,
          )
          .get("core", new Date().toISOString()) as { id: number };
        db.prepare(
          `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, 'lead')`,
        ).run(team.id, String(lead));
        tokens.member = (await createSession("mia")).token;
        tokens.lead = (await createSession("lee")).token;
      }
      await fn((who, path, method = "GET") => send(tokens[who], method, path));
    } finally {
      await closeAppDb();
    }
  });
}

function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#39;|&#x27;|&apos;|&rsquo;|&#8217;|’/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function mainOf(html: string): string {
  const main = /<main\b[\s\S]*?<\/main>/.exec(html);
  assert.ok(main, "the page has a <main>");
  return main[0];
}

/** The rows of the roles table in a piece of HTML, or undefined without one. */
function rolesTable(html: string): Row[] | undefined {
  for (const [table] of html.matchAll(/<table\b[\s\S]*?<\/table>/g)) {
    const rows = [...table.matchAll(/<tr\b[\s\S]*?<\/tr>/g)].map(([row]) =>
      [...row.matchAll(/<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/g)].map((cell) =>
        plain(cell[2]!),
      ),
    );
    const head = (rows[0] ?? []).map((cell) => cell.toLowerCase());
    const at = COLUMNS.map((column) => head.indexOf(column));
    if (at.some((index) => index < 0)) continue;
    assert.ok(
      at[0]! > 0 && at[0]! < at[1]! && at[1]! < at[2]!,
      `columns are job, Admin, Team lead, Member: ${head.join(" | ")}`,
    );
    return rows
      .slice(1)
      .filter((cells) => cells.length === head.length)
      .map((cells) => ({
        job: cells[0]!,
        cells: {
          admin: cells[at[0]!]!.toLowerCase(),
          "team lead": cells[at[1]!]!.toLowerCase(),
          member: cells[at[2]!]!.toLowerCase(),
        },
      }));
  }
  return undefined;
}

async function screen(get: Get, who: Who = "admin"): Promise<Row[]> {
  const page = await get(who, PATH);
  assert.equal(page.status, 200, `${who} GET ${PATH}: ${page.status}`);
  const rows = rolesTable(mainOf(page.text));
  assert.ok(rows, "the page has the roles table");
  return rows;
}

type Grant = { permission: Permission; reach: Reach };

/** Runs `fn` with one role's grant of a permission replaced by `reach`, or
 * removed, and puts the role back. */
async function withGrant(
  id: "admin" | "lead" | "member",
  permission: Permission,
  reach: Reach | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  const role = ROLES.find((r) => r.id === id) as unknown as {
    grants: readonly Grant[];
  };
  const before = role.grants;
  role.grants = [
    ...before.filter((grant) => grant.permission !== permission),
    ...(reach ? [{ permission, reach }] : []),
  ];
  try {
    await fn();
  } finally {
    role.grants = before;
  }
}

/** The row of each permission: the one whose Member cell moves when Member
 * gains or loses that permission. */
async function rowsByPermission(get: Get): Promise<Map<Permission, number>> {
  const base = await screen(get);
  const found = new Map<Permission, number>();
  const member = ROLES.find((role) => role.id === "member")!;
  for (const { name, scope } of PERMISSIONS) {
    const held = member.grants.some((grant) => grant.permission === name);
    const added: Reach = scope === "repo" ? "visible" : "everywhere";
    await withGrant("member", name, held ? undefined : added, async () => {
      const now = await screen(get);
      assert.equal(now.length, base.length, name);
      const moved = now.flatMap((row, i) =>
        row.cells.member === base[i]!.cells.member ? [] : [i],
      );
      assert.equal(moved.length, 1, `one Member cell follows ${name}`);
      found.set(name, moved[0]!);
    });
  }
  assert.equal(new Set(found.values()).size, PERMISSIONS.length);
  return found;
}

const EVERY = ["yes", "all"];
const OWN_REPOS = "own team's repositories";

/** What a cell must read, from the answers of `can()` alone. */
async function expected(
  column: Column,
  permission: Permission,
): Promise<string[]> {
  const scope = PERMISSIONS.find((p) => p.name === permission)!.scope;
  const can = createCan(
    {
      teamRepos: [{ team: 10, kind: "one", value: "acme/own" }],
      teamSources: [{ team: 10, kind: "user", value: "2", role: "lead" }],
    },
    (_user, repo) => repo !== "acme/hidden",
  );
  const user = {
    admin: { id: 1, isAdmin: true },
    "team lead": { id: 2, isAdmin: false },
    member: { id: 3, isAdmin: false },
  }[column];
  if (scope === "repo") {
    const own = await can(user, permission, "acme/own");
    const other = await can(user, permission, "acme/other");
    const hidden = await can(user, permission, "acme/hidden");
    if (hidden) return EVERY;
    if (other) return ["accessible"];
    return own ? [OWN_REPOS] : ["no"];
  }
  if (scope === "team") {
    const own = await can(user, permission, undefined, 10);
    const other = await can(user, permission, undefined, 20);
    if (other) return EVERY;
    return own ? ["own team"] : ["no"];
  }
  return (await can(user, permission)) ? EVERY : ["no"];
}

test("every cell of the Roles table is what can() answers", async () => {
  await withServer(["rbac"], async (get) => {
    const rows = await screen(get);
    assert.equal(rows.length, 16);
    assert.ok(
      rows.every((row) => row.job),
      "every row names its job",
    );
    assert.equal(new Set(rows.map((row) => row.job)).size, 16);
    const at = await rowsByPermission(get);
    for (const { name } of PERMISSIONS) {
      for (const column of COLUMNS) {
        const cell = rows[at.get(name)!]!.cells[column];
        const want = await expected(column, name);
        assert.ok(
          want.includes(cell),
          `${column}, ${name}: the page says "${cell}", can() says ${want.join(" or ")}`,
        );
      }
    }
  });
});

test("changing a role's permission list changes the cell", async () => {
  await withServer(["rbac"], async (get) => {
    const at = await rowsByPermission(get);
    const cases: [
      "admin" | "lead" | "member",
      Column,
      Permission,
      Reach | undefined,
      string,
    ][] = [
      ["admin", "admin", "audit.view", undefined, "no"],
      ["lead", "team lead", "repo.sync", undefined, "no"],
      ["lead", "team lead", "repo.clear", "team-repos", OWN_REPOS],
      ["lead", "team lead", "team.members", undefined, "no"],
      ["member", "member", "repo.view", undefined, "no"],
      ["member", "team lead", "repo.view", undefined, "no"],
      ["member", "member", "repo.sync", "visible", "accessible"],
    ];
    for (const [role, column, permission, reach, want] of cases) {
      await withGrant(role, permission, reach, async () => {
        const rows = await screen(get);
        assert.equal(
          rows[at.get(permission)!]!.cells[column],
          want,
          `${role} ${permission} ${reach ?? "removed"}`,
        );
      });
    }
  });
});

test("the rows come from the permission list", async () => {
  await withServer(["rbac"], async (get) => {
    const list = PERMISSIONS as unknown as { name: string }[];
    const index = list.findIndex((p) => p.name === "mcp.manage");
    const [removed] = list.splice(index, 1);
    try {
      assert.equal((await screen(get)).length, 15);
    } finally {
      list.splice(index, 0, removed!);
    }
    assert.equal((await screen(get)).length, 16);
  });
});

test("every signed in user reads the page, and the line under the table", async () => {
  await withServer(["rbac"], async (get) => {
    for (const who of ["admin", "lead", "member"] as const) {
      const rows = await screen(get, who);
      assert.equal(rows.length, 16, who);
      const main = mainOf((await get(who, PATH)).text);
      const after = main.slice(main.lastIndexOf("</table>"));
      assert.ok(
        plain(after).includes(NOTE),
        `${who}: the line under the table`,
      );
      const home = await get(who, "/");
      assert.ok(home.text.includes(`href="${PATH}"`), `${who}: menu link`);
    }
    assert.notEqual((await get("nobody", PATH)).status, 200);
  });
});

test("the Roles page has nothing that changes anything", async () => {
  await withServer(["rbac"], async (get) => {
    for (const who of ["admin", "member"] as const) {
      await screen(get, who);
      const main = mainOf((await get(who, PATH)).text);
      assert.doesNotMatch(main, /<(form|button|input|select|textarea)\b/i, who);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const answer = await get("admin", PATH, method);
      assert.ok(answer.status >= 400, `${method} ${PATH}: ${answer.status}`);
    }
  });
});

test("without the rbac module the page is not reachable", async () => {
  await withServer(["rbac"], async (get) => {
    await screen(get);
  });
  for (const modules of [undefined, ["audit"]]) {
    await withServer(modules, async (get) => {
      const page = await get("admin", PATH);
      assert.notEqual(page.status, 200, `modules ${String(modules)}`);
      assert.equal(rolesTable(page.text), undefined);
      const settings = await get("admin", "/settings/license");
      assert.equal(settings.status, 200);
      assert.ok(!settings.text.includes(`href="${PATH}"`), "no menu link");
    });
  }
});

test("the docs hold the same table as the screen", async () => {
  const docs = new URL("../../docs/docs/", import.meta.url);
  const tables = readdirSync(docs)
    .filter((file) => file.endsWith(".html"))
    .map((file) => rolesTable(readFileSync(new URL(file, docs), "utf8")))
    .filter((rows) => rows !== undefined);
  assert.equal(tables.length, 1, "one docs page has the roles table");
  await withServer(["rbac"], async (get) => {
    assert.deepEqual(tables[0], await screen(get));
  });
});
