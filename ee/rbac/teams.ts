/** Teams of the `rbac` module: their repositories and their people.
 * `./can.ts` reads the same rows, so a change applies on the next request. */
import type { TeamRepo, TeamSource } from "./can.ts";
import { rbacHost } from "./host.ts";

export type Team = {
  id: number;
  name: string;
  repos: Omit<TeamRepo, "team">[];
  /** `user` is the row in `users`. */
  people: {
    user: number;
    login: string | null;
    role: TeamSource["role"];
  }[];
};

/** The organization of "owner/name". */
export const ownerOf = (repo: string): string =>
  repo.slice(0, repo.indexOf("/"));

/** Organizations first, then repositories, each by name. */
export function listTeams(): Team[] {
  const db = rbacHost().db();
  const teams = db
    .prepare(`SELECT id, name FROM teams ORDER BY lower(name), id`)
    .all() as { id: number; name: string }[];
  const repos = db
    .prepare(
      `SELECT team, kind, value FROM team_repos ORDER BY kind DESC, lower(value)`,
    )
    .all() as TeamRepo[];
  const people = db
    .prepare(
      `SELECT s.team, u.id AS user, u.github_login AS login, s.role
       FROM team_sources s JOIN users u ON CAST(u.id AS TEXT) = s.value
       WHERE s.kind = 'user' ORDER BY lower(u.github_login), u.id`,
    )
    .all() as (Team["people"][number] & { team: number })[];
  return teams.map(({ id, name }) => ({
    id,
    name,
    repos: repos
      .filter((row) => row.team === id)
      .map(({ kind, value }) => ({ kind, value })),
    people: people
      .filter((row) => row.team === id)
      .map(({ user, login, role }) => ({ user, login, role })),
  }));
}

export function findTeam(id: number): Team | undefined {
  return listTeams().find((team) => team.id === id);
}

/** The new team's id, or `exists` when the name is taken in any case. */
export function addTeam(name: string): number | "exists" {
  const lower = name.toLowerCase();
  if (listTeams().some((team) => team.name.toLowerCase() === lower)) {
    return "exists";
  }
  const host = rbacHost();
  const row = host
    .db()
    .prepare(`INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`)
    .get(name, host.now()) as { id: number };
  return row.id;
}

/** Deletes the team with its rows. Users and repositories stay. */
export function removeTeam(id: number): void {
  const db = rbacHost().db();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`DELETE FROM team_repos WHERE team = ?`).run(id);
    db.prepare(`DELETE FROM team_sources WHERE team = ?`).run(id);
    db.prepare(`DELETE FROM teams WHERE id = ?`).run(id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** False when the team has the row already. */
export function addTeamRepo(
  team: number,
  kind: TeamRepo["kind"],
  value: string,
): boolean {
  const added = rbacHost()
    .db()
    .prepare(
      `INSERT OR IGNORE INTO team_repos (team, kind, value) VALUES (?, ?, ?) RETURNING team`,
    )
    .get(team, kind, value);
  return added !== undefined;
}

export function removeTeamRepo(
  team: number,
  kind: string,
  value: string,
): boolean {
  const removed = rbacHost()
    .db()
    .prepare(
      `DELETE FROM team_repos WHERE team = ? AND kind = ? AND value = ? RETURNING team`,
    )
    .get(team, kind, value);
  return removed !== undefined;
}

/** False when the user is in the team already. */
export function addTeamPerson(
  team: number,
  user: number,
  role: TeamSource["role"],
): boolean {
  const added = rbacHost()
    .db()
    .prepare(
      `INSERT OR IGNORE INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, ?) RETURNING team`,
    )
    .get(team, String(user), role);
  return added !== undefined;
}

export function setTeamRole(
  team: number,
  user: number,
  role: TeamSource["role"],
): void {
  rbacHost()
    .db()
    .prepare(
      `UPDATE team_sources SET role = ? WHERE team = ? AND kind = 'user' AND value = ?`,
    )
    .run(role, team, String(user));
}

export function removeTeamPerson(team: number, user: number): void {
  rbacHost()
    .db()
    .prepare(
      `DELETE FROM team_sources WHERE team = ? AND kind = 'user' AND value = ?`,
    )
    .run(team, String(user));
}
