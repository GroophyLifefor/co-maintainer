/** The users and team rows of the `rbac` module, and its first activation.
 *
 * The model is active only while the license has the `rbac` module. Without
 * it nothing here writes, and the single sign-in works as before. */
import { requireModule } from "../license/gate.ts";
import type { LicenseState } from "../license/state.ts";
import type { RbacModel, RbacUser, TeamRepo, TeamSource } from "./can.ts";
import { rbacHost } from "./host.ts";

export const RBAC_MODULE = "rbac";

export type User = {
  id: number;
  /** GitHub's numeric id. Empty until the user signs in with GitHub. */
  githubId: number | null;
  /** Empty for the password sign-in, which has no GitHub account. */
  githubLogin: string | null;
  isAdmin: boolean;
};

type UserRow = {
  id: number;
  github_id: number | null;
  github_login: string | null;
  is_admin: number;
};

export async function listUsers(): Promise<User[]> {
  const rows = rbacHost()
    .db()
    .prepare(
      `SELECT id, github_id, github_login, is_admin FROM users ORDER BY id`,
    )
    .all() as UserRow[];
  return rows.map((row) => ({
    id: row.id,
    githubId: row.github_id,
    githubLogin: row.github_login,
    isAdmin: row.is_admin === 1,
  }));
}

/** The id of the listed user a session belongs to. A GitHub sign-in carries
 * the login, and the password sign-in is the user without one. */
export function userIdOf(login: string, password: boolean): number | undefined {
  const db = rbacHost().db();
  const row = (
    password
      ? db
          .prepare(
            `SELECT id FROM users WHERE github_login IS NULL ORDER BY id LIMIT 1`,
          )
          .get()
      : db
          .prepare(`SELECT id FROM users WHERE github_login = ? COLLATE NOCASE`)
          .get(login)
  ) as { id: number } | undefined;
  return row?.id;
}

/** The listed user a session belongs to, or undefined for a session of nobody
 * on the list. */
export function signedInUser(
  login: string,
  password: boolean,
): RbacUser | undefined {
  const id = userIdOf(login, password);
  if (id === undefined) return undefined;
  const row = rbacHost()
    .db()
    .prepare(`SELECT is_admin FROM users WHERE id = ?`)
    .get(id) as { is_admin: number };
  return { id, isAdmin: row.is_admin === 1 };
}

/** The team rows `can()` reads. Sources of a kind this build does not know
 * are left out, so they grant nothing. */
export function readRbacModel(): RbacModel {
  const db = rbacHost().db();
  const teamRepos = db
    .prepare(`SELECT team, kind, value FROM team_repos`)
    .all() as TeamRepo[];
  const teamSources = (
    db
      .prepare(`SELECT team, kind, value, role FROM team_sources`)
      .all() as TeamSource[]
  ).filter((source) => source.kind === "user");
  return { teamRepos, teamSources };
}

/** Opens the model when the license has the `rbac` module. On the first
 * activation, when no user exists yet, the password sign-in and the GitHub
 * account allowed to sign in become admins, in one transaction. Later calls
 * change nothing, so it is safe on every license check. Returns whether the
 * module is open. */
export async function activateRbac(
  state: LicenseState | undefined,
): Promise<boolean> {
  if (!requireModule(state, RBAC_MODULE)) return false;
  const host = rbacHost();
  const db = host.db();
  db.exec("BEGIN IMMEDIATE");
  try {
    seedAdmins(host.allowedUser()?.trim());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return true;
}

/** On an empty users table, adds the password sign-in and `allowed` as
 * admins and returns their ids. Runs inside the caller's transaction. */
function seedAdmins(allowed: string | undefined): number[] {
  const host = rbacHost();
  const db = host.db();
  if (db.prepare(`SELECT 1 AS one FROM users LIMIT 1`).get()) return [];
  const insert = db.prepare(
    `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (NULL, ?, 1, ?) RETURNING id`,
  );
  const now = host.now();
  const ids = [(insert.get(null, now) as { id: number }).id];
  if (allowed) ids.push((insert.get(allowed, now) as { id: number }).id);
  return ids;
}

/** Makes `login`, about to become the GitHub account allowed to sign in, an
 * admin while the `rbac` module is open: a listed login keeps its row and
 * becomes an admin, an unlisted one is added, and an empty users table gets
 * the first activation's admins. Without the module nothing is written and
 * undefined comes back. Otherwise the returned function takes the change
 * back, for when the setting itself cannot be saved. A failed write throws
 * and leaves the table as it was. */
export function admitAllowedLogin(
  state: LicenseState | undefined,
  login: string,
): (() => void) | undefined {
  if (!requireModule(state, RBAC_MODULE)) return undefined;
  const db = rbacHost().db();
  const allowed = login.trim();
  let added: number[] = [];
  let promoted: number[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    added = seedAdmins(allowed);
    if (added.length === 0) {
      const listed = db
        .prepare(
          `SELECT id, is_admin FROM users WHERE github_login = ? COLLATE NOCASE`,
        )
        .all(allowed) as { id: number; is_admin: number }[];
      promoted = listed.filter((row) => row.is_admin !== 1).map((r) => r.id);
      for (const id of promoted) {
        db.prepare(`UPDATE users SET is_admin = 1 WHERE id = ?`).run(id);
      }
      if (listed.length === 0) {
        added = [
          (
            db
              .prepare(
                `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (NULL, ?, 1, ?) RETURNING id`,
              )
              .get(allowed, rbacHost().now()) as { id: number }
          ).id,
        ];
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error(
      `${allowed} could not be added as an admin: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return () => {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of promoted) {
        db.prepare(`UPDATE users SET is_admin = 0 WHERE id = ?`).run(id);
      }
      for (const id of added) {
        db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
}
