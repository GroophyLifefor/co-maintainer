/** The repositories GitHub says a user's linked account can access, kept with
 * the time they were read. Names are stored in lower case. */
import { rbacHost } from "./host.ts";

export type RepoAccess = {
  repos: string[];
  /** GitHub left out organizations that need a SAML SSO sign-in. */
  sso: boolean;
  checkedAt: string;
};

export function readRepoAccess(userId: number): RepoAccess | undefined {
  const row = rbacHost()
    .db()
    .prepare(
      `SELECT repos, sso, checked_at FROM github_repo_access WHERE user_id = ?`,
    )
    .get(userId) as
    | { repos: string; sso: number; checked_at: string }
    | undefined;
  return (
    row && {
      repos: JSON.parse(row.repos) as string[],
      sso: row.sso === 1,
      checkedAt: row.checked_at,
    }
  );
}

/** Stores the list read for the account `githubId`. Nothing is stored when the
 * user unlinked or linked another account while GitHub was answering. */
export function saveRepoAccess(
  userId: number,
  githubId: number,
  repos: string[],
  sso: boolean,
): void {
  rbacHost()
    .db()
    .prepare(
      `INSERT OR REPLACE INTO github_repo_access (user_id, repos, sso, checked_at) SELECT user_id, ?, ?, ? FROM github_links WHERE user_id = ? AND github_id = ? AND access_token IS NOT NULL`,
    )
    .run(
      JSON.stringify(repos.map((repo) => repo.toLowerCase())),
      sso ? 1 : 0,
      rbacHost().now(),
      userId,
      githubId,
    );
}

export function removeRepoAccess(userId: number): void {
  rbacHost()
    .db()
    .prepare(`DELETE FROM github_repo_access WHERE user_id = ?`)
    .run(userId);
}

/** The users with a working link whose list is missing or was read at or
 * before `before`. */
export function usersDueForRepoAccess(before: string): number[] {
  const rows = rbacHost()
    .db()
    .prepare(
      `SELECT l.user_id FROM github_links l LEFT JOIN github_repo_access a ON a.user_id = l.user_id WHERE l.access_token IS NOT NULL AND (a.checked_at IS NULL OR a.checked_at <= ?)`,
    )
    .all(before) as { user_id: number }[];
  return rows.map((row) => row.user_id);
}
