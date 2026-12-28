/** Every webhook delivery is recorded here, whether it was acted on or not,
 * so a skipped pull request stays visible instead of silent. */
import { getAppDb } from "./app_db.ts";
import { nowIso } from "../util/time.ts";
import type { DeliveryRow } from "./rows.ts";

export function recordDelivery(row: {
  deliveryId: string;
  event: string;
  action?: string;
  repo?: string;
  prNumber?: number;
  outcome: string;
  reason?: string;
}): void {
  const receivedAt = nowIso();
  const db = getAppDb();
  // A delivery that failed can be sent again under the same id, so its error
  // row gives way to what happened this time.
  db.prepare(
    `INSERT OR REPLACE INTO deliveries
       (delivery_id, event, action, repo, pr_number, received_at, outcome, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.deliveryId,
    row.event,
    row.action ?? null,
    row.repo ?? null,
    row.prNumber ?? null,
    receivedAt,
    row.outcome,
    row.reason ?? null,
  );
  // Kept apart from the rows, which the cleanup deletes after a while.
  db.prepare(
    `INSERT INTO webhook_seen (id, received_at) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE
     SET received_at = max(received_at, excluded.received_at)`,
  ).run(receivedAt);
}

/** Whether this delivery is already dealt with. One whose dispatch failed is
 * not, so sending it again processes it. */
export function hasDelivery(deliveryId: string): boolean {
  return (
    getAppDb()
      .prepare(
        `SELECT 1 FROM deliveries WHERE delivery_id = ? AND outcome != 'error'`,
      )
      .get(deliveryId) !== undefined
  );
}

/** Returns how many rows were deleted. */
export function deleteDeliveriesBefore(before: string): number {
  const { changes } = getAppDb()
    .prepare(`DELETE FROM deliveries WHERE received_at < ?`)
    .run(before);
  return Number(changes);
}

export function listSkipped(repo?: string): DeliveryRow[] {
  const where = repo
    ? `WHERE outcome != 'enqueued' AND repo = ?`
    : `WHERE outcome != 'enqueued'`;
  const db = getAppDb().prepare<DeliveryRow>(
    `SELECT * FROM deliveries ${where} ORDER BY received_at DESC`,
  );
  return repo ? db.all(repo) : db.all();
}

/** The newest delivery for one repository, whatever its outcome, so a repo
 * page can say when GitHub last reached it instead of showing nothing. */
export function lastDeliveryForRepo(repo: string): DeliveryRow | undefined {
  return getAppDb()
    .prepare<DeliveryRow>(
      `SELECT * FROM deliveries WHERE repo = ? ORDER BY received_at DESC LIMIT 1`,
    )
    .get(repo);
}

/** When GitHub last delivered a webhook to this server, of any kind and for
 * any repo, for the setup checklist's webhook step. It outlives the delivery
 * rows, which the cleanup deletes after a while. */
export function lastWebhookAt(): string | undefined {
  return getAppDb()
    .prepare<{ received_at: string }>(
      `SELECT received_at FROM webhook_seen WHERE id = 1`,
    )
    .get()?.received_at;
}
