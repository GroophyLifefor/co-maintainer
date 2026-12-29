/** The users and team rows of the `rbac` module, and its first activation.
 *
 * The model is active only while the license has the `rbac` module. A server
 * that never had it keeps the single sign-in. One that loses it keeps every
 * record and lets only its admins sign in. */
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

/** Puts the password sign-in back on the list as an admin, for a spent
 * sign-in link: whoever made it has the server, and this is how they get it
 * back. Returns whether anything changed. */
export function restorePasswordAdmin(): boolean {
  const host = rbacHost();
  const db = host.db();
  const id = userIdOf("", true);
  if (id === undefined) {
    db.prepare(
      `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (NULL, NULL, 1, ?)`,
    ).run(host.now());
    return true;
  }
  const raised = db
    .prepare(
      `UPDATE users SET is_admin = 1 WHERE id = ? AND is_admin = 0 RETURNING id`,
    )
    .get(id);
  return raised !== undefined;
}

/** One row of the Users page. */
export type ListedUser = User & {
  /** The login of the GitHub account they linked, if any. */
  linkedLogin: string | null;
  lastSeenAt: string | null;
  teams: { name: string; role: "lead" | "member" }[];
};

export function listUserDetails(): ListedUser[] {
  const db = rbacHost().db();
  const rows = db
    .prepare(
      `SELECT u.id, u.github_id, u.github_login, u.is_admin, u.last_seen_at, l.github_login AS linked_login
       FROM users u LEFT JOIN github_links l ON l.user_id = u.id AND l.access_token IS NOT NULL
       ORDER BY u.id`,
    )
    .all() as (UserRow & {
    last_seen_at: string | null;
    linked_login: string | null;
  })[];
  const teams = db
    .prepare(
      `SELECT s.value AS user_id, t.name, s.role FROM team_sources s JOIN teams t ON t.id = s.team
       WHERE s.kind = 'user' ORDER BY t.name`,
    )
    .all() as { user_id: string; name: string; role: "lead" | "member" }[];
  return rows.map((row) => ({
    id: row.id,
    githubId: row.github_id,
    githubLogin: row.github_login,
    isAdmin: row.is_admin === 1,
    linkedLogin: row.linked_login,
    lastSeenAt: row.last_seen_at,
    teams: teams
      .filter((team) => team.user_id === String(row.id))
      .map(({ name, role }) => ({ name, role })),
  }));
}

export function findUser(id: number): User | undefined {
  const row = rbacHost()
    .db()
    .prepare(
      `SELECT id, github_id, github_login, is_admin FROM users WHERE id = ?`,
    )
    .get(id) as UserRow | undefined;
  return (
    row && {
      id: row.id,
      githubId: row.github_id,
      githubLogin: row.github_login,
      isAdmin: row.is_admin === 1,
    }
  );
}

/** Adds a GitHub account as a Member. `exists` when its id or its login is on
 * the list already, and nothing changes then. */
export function addUser(account: {
  id: number;
  login: string;
}): "added" | "exists" {
  const host = rbacHost();
  const db = host.db();
  const held = db
    .prepare(
      `SELECT 1 AS one FROM users WHERE github_id = ? OR github_login = ? COLLATE NOCASE`,
    )
    .get(account.id, account.login);
  if (held) return "exists";
  db.prepare(
    `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (?, ?, 0, ?)`,
  ).run(account.id, account.login, host.now());
  return "added";
}

/** Whether this server has users, which only an open module makes. */
export function hasUsers(): boolean {
  return (
    rbacHost().db().prepare(`SELECT 1 AS one FROM users LIMIT 1`).get() !==
    undefined
  );
}

type ListedRow = {
  id: number;
  github_login: string | null;
  is_admin: number;
};

/** The row of a GitHub account: by GitHub's id, so a renamed login stays the
 * same user, and by login only while no id is stored. */
function listedRow(account: {
  id: number;
  login: string;
}): ListedRow | undefined {
  const db = rbacHost().db();
  return (db
    .prepare(`SELECT id, github_login, is_admin FROM users WHERE github_id = ?`)
    .get(account.id) ??
    db
      .prepare(
        `SELECT id, github_login, is_admin FROM users WHERE github_login = ? COLLATE NOCASE AND github_id IS NULL`,
      )
      .get(account.login)) as ListedRow | undefined;
}

/** Whether the GitHub account is that of a listed admin. */
export function isAdminAccount(account: {
  id: number;
  login: string;
}): boolean {
  return listedRow(account)?.is_admin === 1;
}

/** Lets in a GitHub account that just signed in, when it is on the list. The
 * row is found as `listedRow` says. It then takes the account's id and
 * login. A login another row holds is refused, because a session names its
 * user by login. `renamedFrom` is the login the row had before a rename: its
 * sessions have to end, or they would belong to whoever takes that login. */
export function admitUser(account: {
  id: number;
  login: string;
}): { renamedFrom?: string } | undefined {
  const db = rbacHost().db();
  const row = listedRow(account);
  if (!row) return undefined;
  const other = db
    .prepare(
      `SELECT 1 AS one FROM users WHERE github_login = ? COLLATE NOCASE AND id != ?`,
    )
    .get(account.login, row.id);
  if (other) return undefined;
  db.prepare(
    `UPDATE users SET github_id = ?, github_login = ? WHERE id = ?`,
  ).run(account.id, account.login, row.id);
  const before = row.github_login;
  return before && before.toLowerCase() !== account.login.toLowerCase()
    ? { renamedFrom: before }
    : {};
}

/** The sign-in methods the server accepts right now. */
export type SignInMethods = { password: boolean; github: boolean };

type Admin = { id: number; githubLogin: string | null; isAdmin: boolean };

const canSignIn = (user: Admin, open: SignInMethods): boolean =>
  user.githubLogin === null ? open.password : open.github;

/** Why `user` has to stay an admin, or undefined when they may go.
 * `no-sign-in`: other admins exist, but none of them can sign in with an open
 * method, so nobody could manage the server afterwards. */
export function adminHold(
  users: Admin[],
  user: Admin,
  open: SignInMethods,
): "last-admin" | "no-sign-in" | undefined {
  if (!user.isAdmin) return undefined;
  const others = users.filter((other) => other.isAdmin && other.id !== user.id);
  if (others.length === 0) return "last-admin";
  if (!others.some((other) => canSignIn(other, open))) return "no-sign-in";
  return undefined;
}

function admins(): Admin[] {
  const rows = rbacHost()
    .db()
    .prepare(`SELECT id, github_login FROM users WHERE is_admin = 1`)
    .all() as { id: number; github_login: string | null }[];
  return rows.map((row) => ({
    id: row.id,
    githubLogin: row.github_login,
    isAdmin: true,
  }));
}

/** Whether at least one admin can sign in with these methods. */
export function anAdminCanSignIn(open: SignInMethods): boolean {
  return admins().some((admin) => canSignIn(admin, open));
}

export type AdminChange =
  | "changed"
  | "unchanged"
  | "last-admin"
  | "no-sign-in"
  | "missing";

/** One change of one user, in a transaction, so two requests cannot both
 * take away the last two admins. */
function changeUser(
  id: number,
  change: (user: User) => AdminChange,
): AdminChange {
  const db = rbacHost().db();
  db.exec("BEGIN IMMEDIATE");
  try {
    const user = findUser(id);
    const result = user ? change(user) : "missing";
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function setAdmin(
  id: number,
  admin: boolean,
  open: SignInMethods,
): AdminChange {
  return changeUser(id, (user) => {
    if (user.isAdmin === admin) return "unchanged";
    const hold = admin ? undefined : adminHold(admins(), user, open);
    if (hold) return hold;
    rbacHost()
      .db()
      .prepare(`UPDATE users SET is_admin = ? WHERE id = ?`)
      .run(admin ? 1 : 0, id);
    return "changed";
  });
}

/** Deletes the user with their team places and GitHub link. Their sessions
 * are the product's, which ends them. */
export function removeUser(id: number, open: SignInMethods): AdminChange {
  return changeUser(id, (user) => {
    const hold = adminHold(admins(), user, open);
    if (hold) return hold;
    const db = rbacHost().db();
    db.prepare(
      `DELETE FROM team_sources WHERE kind = 'user' AND value = ?`,
    ).run(String(id));
    db.prepare(`DELETE FROM github_links WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
    return "changed";
  });
}

const SEEN_EVERY_MS = 60 * 1000;

/** At most one write per minute per user. A failed write is only logged: the
 * time must not refuse the request. */
export function touchUser(id: number): void {
  const now = rbacHost().now();
  const before = new Date(Date.parse(now) - SEEN_EVERY_MS).toISOString();
  try {
    rbacHost()
      .db()
      .prepare(
        `UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
      )
      .run(now, id, before);
  } catch (error) {
    console.error(
      "[rbac] Could not write when the user was last seen:",
      error instanceof Error ? error.message : String(error),
    );
  }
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

/** The audit row of a change. */
export type AllowedAdmin = { summary: string; target: string };

/** What `admitAllowedLogin` is about to change for `login`, read before it
 * runs. Undefined without the module, or when the login is an admin already. */
export function allowedAdmin(
  state: LicenseState | undefined,
  login: string,
): AllowedAdmin | undefined {
  if (!requireModule(state, RBAC_MODULE)) return undefined;
  const name = login.trim();
  const user = signedInUser(name, false);
  if (user?.isAdmin) return undefined;
  return {
    summary: user ? "Made a user an admin" : "Added a user as an admin",
    target: `@${name}`,
  };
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
