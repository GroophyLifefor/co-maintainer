/** The users and team rows of the `rbac` module, and its first activation.
 *
 * The model is active only while the license has the `rbac` module. Without
 * it nothing here writes, and the single sign-in works as before. */
import { readConfig } from "../../src/config.ts";
import { getAppDb } from "../../src/store/app_db.ts";
import { nowIso } from "../../src/util/time.ts";
import { requireModule } from "../license/gate.ts";
import type { LicenseState } from "../license/state.ts";
import type { RbacModel, TeamRepo, TeamSource } from "./can.ts";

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
  return getAppDb()
    .prepare<UserRow>(
      `SELECT id, github_id, github_login, is_admin FROM users ORDER BY id`,
    )
    .all()
    .map((row) => ({
      id: row.id,
      githubId: row.github_id,
      githubLogin: row.github_login,
      isAdmin: row.is_admin === 1,
    }));
}

/** The team rows `can()` reads. Sources of a kind this build does not know
 * are left out, so they grant nothing. */
export function readRbacModel(): RbacModel {
  const db = getAppDb();
  const teamRepos = db
    .prepare<TeamRepo>(`SELECT team, kind, value FROM team_repos`)
    .all();
  const teamSources = db
    .prepare<TeamSource>(`SELECT team, kind, value, role FROM team_sources`)
    .all()
    .filter((source) => source.kind === "user");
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
  const db = getAppDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const any = db.prepare(`SELECT 1 AS one FROM users LIMIT 1`).get();
    if (!any) {
      const insert = db.prepare(
        `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (NULL, ?, 1, ?)`,
      );
      const now = nowIso();
      insert.run(null, now);
      const allowed = readConfig().githubOAuthAllowedUser?.trim();
      if (allowed) insert.run(allowed, now);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return true;
}
