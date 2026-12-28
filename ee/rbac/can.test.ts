/** The permission table of the three fixed roles, asked through one `can()`.
 *
 * The interface these tests expect:
 *
 * - `PERMISSIONS` in `./permissions.ts`: a list of `{ name, scope }`.
 * - `createCan(model, sees)` in `./can.ts` returns
 *   `can(user, permission, repo?, team?)`. `repo` is "owner/name". `team` is a
 *   team id and only matters to a team scoped permission.
 * - `model` holds the rows of `team_repos` and `team_sources` as
 *   `teamRepos` and `teamSources`. The `value` of a "user" source is the
 *   user's `id` as text.
 * - `sees(user, repo)` is the visibility input.
 * - A user is at least `{ id, isAdmin }`. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCan } from "./can.ts";
import { PERMISSIONS } from "./permissions.ts";

const SERVER = [
  "model.manage",
  "license.manage",
  "users.manage",
  "teams.manage",
  "server.manage",
  "repos.manage",
  "audit.view",
  "cli.manage",
  "mcp.manage",
] as const;
const TEAM = ["team.members"] as const;
const REPO = [
  "repo.view",
  "repo.configure",
  "repo.sync",
  "repo.clear",
  "review.run",
  "cost.view",
] as const;
const SELF = ["self.account"] as const;
const ALL = [...SERVER, ...TEAM, ...REPO, ...SELF];
const CHANGING = ["repo.configure", "repo.sync", "review.run"] as const;

const ADMIN = { id: 1, isAdmin: true };
/** Leads team A and is a plain member of team B. */
const LEAD = { id: 2, isAdmin: false };
const MEMBER = { id: 3, isAdmin: false };
const LONER = { id: 4, isAdmin: false };

const TEAM_A = 10;
const TEAM_B = 20;
const REPO_A = "solo/alpha";
const REPO_B = "solo/beta";
const REPO_NONE = "solo/unassigned";

const model = {
  teamRepos: [
    { team: TEAM_A, kind: "one" as const, value: REPO_A },
    { team: TEAM_B, kind: "one" as const, value: REPO_B },
  ],
  teamSources: [
    { team: TEAM_A, kind: "user" as const, value: "2", role: "lead" as const },
    {
      team: TEAM_B,
      kind: "user" as const,
      value: "2",
      role: "member" as const,
    },
    {
      team: TEAM_A,
      kind: "user" as const,
      value: "3",
      role: "member" as const,
    },
  ],
};

const seesAll = () => true;

test("the permission list holds the 17 permissions with their scopes", () => {
  const expected = [
    ...SERVER.map((name) => `${name} server`),
    ...TEAM.map((name) => `${name} team`),
    ...REPO.map((name) => `${name} repo`),
    ...SELF.map((name) => `${name} self`),
  ].sort();
  assert.equal(expected.length, 17);
  assert.deepEqual(
    PERMISSIONS.map((p) => `${p.name} ${p.scope}`).sort(),
    expected,
  );
});

test("an admin has every permission on every repository and team", async () => {
  const can = createCan(model, () => false);
  for (const permission of ALL) {
    for (const repo of [REPO_A, REPO_B, REPO_NONE]) {
      assert.equal(await can(ADMIN, permission, repo), true, permission);
    }
  }
  for (const permission of [...SERVER, ...SELF]) {
    assert.equal(await can(ADMIN, permission), true, permission);
  }
  for (const team of [TEAM_A, TEAM_B]) {
    assert.equal(await can(ADMIN, "team.members", undefined, team), true);
  }
});

test("a team lead gets the table's answer for every permission", async () => {
  const can = createCan(model, seesAll);
  for (const permission of SERVER) {
    assert.equal(await can(LEAD, permission), false, permission);
    assert.equal(await can(LEAD, permission, REPO_A), false, permission);
  }
  assert.equal(await can(LEAD, "team.members", undefined, TEAM_A), true);
  assert.equal(await can(LEAD, "team.members", undefined, TEAM_B), false);
  for (const repo of [REPO_A, REPO_B, REPO_NONE]) {
    assert.equal(await can(LEAD, "repo.view", repo), true, repo);
    assert.equal(await can(LEAD, "repo.clear", repo), false, repo);
  }
  for (const permission of CHANGING) {
    assert.equal(await can(LEAD, permission, REPO_A), true, permission);
    assert.equal(await can(LEAD, permission, REPO_B), false, permission);
    assert.equal(await can(LEAD, permission, REPO_NONE), false, permission);
  }
  assert.equal(await can(LEAD, "self.account"), true);
});

for (const [who, user] of [
  ["a team member", MEMBER],
  ["a user in no team", LONER],
] as const) {
  test(`${who} can view what is visible and manage its own account, nothing else`, async () => {
    const can = createCan(model, (_user, repo) => repo !== REPO_B);
    for (const repo of [REPO_A, REPO_NONE]) {
      assert.equal(await can(user, "repo.view", repo), true, repo);
    }
    assert.equal(await can(user, "repo.view", REPO_B), false);
    assert.equal(await can(user, "self.account"), true);
    for (const permission of [...SERVER, ...CHANGING, "repo.clear"] as const) {
      for (const repo of [REPO_A, REPO_B, REPO_NONE]) {
        assert.equal(await can(user, permission, repo), false, permission);
      }
    }
    for (const permission of SERVER) {
      assert.equal(await can(user, permission), false, permission);
    }
    for (const team of [TEAM_A, TEAM_B]) {
      assert.equal(await can(user, "team.members", undefined, team), false);
    }
  });
}

test("seeing another team's repository does not let a lead change it", async () => {
  const can = createCan(model, seesAll);
  assert.equal(await can(LEAD, "repo.view", REPO_B), true);
  for (const permission of CHANGING) {
    assert.equal(await can(LEAD, permission, REPO_B), false, permission);
  }
});

test("no repository permission without seeing the repository, except for an admin", async () => {
  const asked: string[] = [];
  const can = createCan(model, (user, repo) => {
    asked.push(`${user.id} ${repo}`);
    return false;
  });
  for (const permission of REPO) {
    assert.equal(await can(LEAD, permission, REPO_A), false, permission);
    assert.equal(await can(ADMIN, permission, REPO_A), true, permission);
  }
  assert.ok(asked.includes(`2 ${REPO_A}`));
  assert.ok(!asked.some((entry) => entry.startsWith("1 ")));
});

test("an org row covers a repository added to the org after the row was written", async () => {
  const repos = ["acme/old"];
  const can = createCan(
    {
      teamRepos: [{ team: TEAM_A, kind: "org" as const, value: "acme" }],
      teamSources: model.teamSources,
    },
    (_user, repo) => repos.includes(repo),
  );
  assert.equal(await can(LEAD, "repo.configure", "acme/new"), false);
  repos.push("acme/new", "acme-labs/new");
  for (const permission of CHANGING) {
    assert.equal(await can(LEAD, permission, "acme/new"), true, permission);
    assert.equal(
      await can(LEAD, permission, "acme-labs/new"),
      false,
      permission,
    );
  }
});
