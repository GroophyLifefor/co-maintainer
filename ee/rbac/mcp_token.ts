/** The one MCP token a user of the `rbac` module makes on the Account page.
 * Only its hash is stored. Removing the user deletes it with them. */
import { rbacHost } from "./host.ts";

/** When the user made the token they hold, or undefined without one. */
export function mcpTokenCreatedAt(userId: number): string | undefined {
  const row = rbacHost()
    .db()
    .prepare(`SELECT created_at FROM user_mcp_tokens WHERE user_id = ?`)
    .get(userId) as { created_at: string } | undefined;
  return row?.created_at;
}

/** Stores the token in place of the one the user had. */
export function saveMcpToken(userId: number, tokenHash: string): void {
  const host = rbacHost();
  host
    .db()
    .prepare(
      `INSERT OR REPLACE INTO user_mcp_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)`,
    )
    .run(userId, tokenHash, host.now());
}

/** Returns whether there was a token to remove. */
export function removeMcpToken(userId: number): boolean {
  const removed = rbacHost()
    .db()
    .prepare(`DELETE FROM user_mcp_tokens WHERE user_id = ? RETURNING user_id`)
    .get(userId);
  return removed !== undefined;
}

export function mcpTokenUser(tokenHash: string): number | undefined {
  const row = rbacHost()
    .db()
    .prepare(`SELECT user_id FROM user_mcp_tokens WHERE token_hash = ?`)
    .get(tokenHash) as { user_id: number } | undefined;
  return row?.user_id;
}
