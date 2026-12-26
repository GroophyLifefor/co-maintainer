/** The one GitHub account a user of the `rbac` module links, with the user
 * access token and the refresh token GitHub gave for it.
 *
 * The link is held by GitHub's numeric id, so a renamed login stays the same
 * account. Both tokens are stored sealed (AES-256-GCM) with a key the product
 * keeps outside the database. A link whose refresh GitHub refused keeps its
 * row without tokens, so the page can say it expired. It counts as not linked,
 * and another user may take the account. */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { rbacHost } from "./host.ts";
import { removeRepoAccess } from "./repo_access.ts";

export type GithubAccount = { id: number; login: string };

/** What GitHub returns for a user. Lifetimes are in seconds. An App with
 * expiring user tokens turned off sends no lifetime and no refresh token. */
export type UserTokens = {
  accessToken: string;
  expiresIn?: number;
  refreshToken?: string;
  refreshExpiresIn?: number;
};

/** `rejected` is GitHub refusing the refresh token. `failed` is anything that
 * says nothing about the link, such as a network error. */
export type RefreshResult =
  | { kind: "ok"; tokens: UserTokens }
  | { kind: "rejected" }
  | { kind: "failed" };

export type Refresh = (refreshToken: string) => Promise<RefreshResult>;

export type GithubLink =
  | { state: "none" }
  | { state: "expired" }
  | { state: "linked"; login: string; githubId: number };

/** An access token with less than this left is refreshed. */
export const REFRESH_MARGIN_MS = 15 * 60 * 1000;

type LinkRow = {
  github_id: number;
  github_login: string;
  access_token: string | null;
  refresh_token: string | null;
  access_expires_at: string | null;
  refresh_expires_at: string | null;
};

function seal(key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

/** Undefined for a value this key did not seal. */
function unseal(key: Buffer, sealed: string): string | undefined {
  try {
    const bytes = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      bytes.subarray(0, 12),
    );
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([
      decipher.update(bytes.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return undefined;
  }
}

function after(seconds: number | undefined): string | null {
  if (seconds === undefined) return null;
  return new Date(Date.parse(rbacHost().now()) + seconds * 1000).toISOString();
}

function readRow(userId: number): LinkRow | undefined {
  return rbacHost()
    .db()
    .prepare(`SELECT * FROM github_links WHERE user_id = ?`)
    .get(userId) as LinkRow | undefined;
}

function linkOf(row: LinkRow | undefined): GithubLink {
  if (!row) return { state: "none" };
  if (row.access_token === null) return { state: "expired" };
  return { state: "linked", login: row.github_login, githubId: row.github_id };
}

/** Links `account` to the user in place of the one they had. `taken` when
 * another user holds it, and nothing changes then. */
export function saveLink(
  userId: number,
  account: GithubAccount,
  tokens: UserTokens,
  key: Buffer,
): "saved" | "taken" {
  const db = rbacHost().db();
  const holder = db
    .prepare(
      `SELECT user_id, access_token FROM github_links WHERE github_id = ?`,
    )
    .get(account.id) as
    | { user_id: number; access_token: string | null }
    | undefined;
  if (holder && holder.user_id !== userId) {
    if (holder.access_token !== null) return "taken";
    removeLink(holder.user_id);
  }
  // Another account has another list of repositories.
  if (readRow(userId)?.github_id !== account.id) removeRepoAccess(userId);
  db.prepare(
    `INSERT OR REPLACE INTO github_links (user_id, github_id, github_login, access_token, refresh_token, access_expires_at, refresh_expires_at, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    userId,
    account.id,
    account.login,
    seal(key, tokens.accessToken),
    tokens.refreshToken ? seal(key, tokens.refreshToken) : null,
    after(tokens.expiresIn),
    after(tokens.refreshExpiresIn),
    rbacHost().now(),
  );
  return "saved";
}

/** Deletes the link, both tokens and the list read with them. */
export function removeLink(userId: number): void {
  removeRepoAccess(userId);
  rbacHost()
    .db()
    .prepare(`DELETE FROM github_links WHERE user_id = ?`)
    .run(userId);
}

/** Drops the tokens, unless the user linked again since `row` was read. */
function expire(userId: number, row: LinkRow): void {
  rbacHost()
    .db()
    .prepare(
      `UPDATE github_links SET access_token = NULL, refresh_token = NULL, access_expires_at = NULL, refresh_expires_at = NULL WHERE user_id = ? AND access_token = ?`,
    )
    .run(userId, row.access_token);
}

function due(row: LinkRow): boolean {
  return (
    row.access_token !== null &&
    row.access_expires_at !== null &&
    Date.parse(row.access_expires_at) - Date.parse(rbacHost().now()) <
      REFRESH_MARGIN_MS
  );
}

async function renew(
  userId: number,
  key: Buffer,
  refresh: Refresh,
): Promise<void> {
  const row = readRow(userId);
  if (!row || !due(row)) return;
  const token = row.refresh_token ? unseal(key, row.refresh_token) : undefined;
  const lapsed =
    row.refresh_expires_at !== null &&
    row.refresh_expires_at <= rbacHost().now();
  if (token === undefined || lapsed) return expire(userId, row);
  const result = await refresh(token);
  if (result.kind === "rejected") return expire(userId, row);
  if (result.kind === "failed") return;
  // GitHub's refresh token works once, so the new pair replaces the old one.
  // Not when the user linked again or unlinked while GitHub was answering.
  const next = result.tokens;
  rbacHost()
    .db()
    .prepare(
      `UPDATE github_links SET access_token = ?, refresh_token = ?, access_expires_at = ?, refresh_expires_at = ? WHERE user_id = ? AND access_token = ?`,
    )
    .run(
      seal(key, next.accessToken),
      next.refreshToken ? seal(key, next.refreshToken) : null,
      after(next.expiresIn),
      after(next.refreshExpiresIn),
      userId,
      row.access_token,
    );
}

/** One refresh at a time per user: a second use of the same refresh token
 * would be refused and end a working link. */
const renewing = new Map<number, Promise<void>>();

/** The user's link, with the access token refreshed first when it is about to
 * expire. Without `refresh` (no client credentials) nothing is asked. */
export async function currentLink(
  userId: number,
  key: Buffer,
  refresh: Refresh | undefined,
): Promise<GithubLink> {
  if (refresh) {
    let running = renewing.get(userId);
    if (!running) {
      running = renew(userId, key, refresh).finally(() =>
        renewing.delete(userId),
      );
      renewing.set(userId, running);
    }
    await running;
  }
  return linkOf(readRow(userId));
}

/** The access token of the user's link, to ask GitHub as the user. */
export function accessTokenOf(userId: number, key: Buffer): string | undefined {
  const sealed = readRow(userId)?.access_token;
  return sealed ? unseal(key, sealed) : undefined;
}

/** Refreshes every link that is about to expire. */
export async function refreshDueLinks(
  key: Buffer,
  refresh: Refresh,
): Promise<void> {
  const rows = rbacHost()
    .db()
    .prepare(`SELECT user_id FROM github_links`)
    .all() as { user_id: number }[];
  for (const { user_id } of rows) await currentLink(user_id, key, refresh);
}
