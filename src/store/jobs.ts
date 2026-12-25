/** Row storage only. Queue behaviour (claim, supersede, debounce) lives in
 * `services/jobs.ts`, built on top of these primitives. */
import { getAppDb } from "./app_db.ts";
import { nowIso } from "../util/time.ts";
import type { JobRow } from "./rows.ts";

export function insertJob(row: {
  id: string;
  type: string;
  repo: string;
  prNumber?: number;
  args?: unknown;
  deliveryId?: string;
  queueKey?: string;
}): void {
  getAppDb()
    .prepare(
      `INSERT INTO jobs
       (id, type, repo, pr_number, status, args, delivery_id, queue_key, created_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.type,
      row.repo,
      row.prNumber ?? null,
      JSON.stringify(row.args ?? {}),
      row.deliveryId ?? null,
      row.queueKey ?? null,
      nowIso(),
    );
}

export function setJobStatus(
  id: string,
  status: JobRow["status"],
  patch: Partial<
    Pick<JobRow, "error" | "superseded_by" | "cancel_reason">
  > = {},
): void {
  const startedAt = status === "running" ? nowIso() : undefined;
  const finishedAt = ["done", "failed", "canceled"].includes(status)
    ? nowIso()
    : undefined;
  getAppDb()
    .prepare(
      `UPDATE jobs SET status = ?,
       started_at = COALESCE(?, started_at),
       finished_at = COALESCE(?, finished_at),
       error = COALESCE(?, error),
       superseded_by = COALESCE(?, superseded_by),
       cancel_reason = COALESCE(?, cancel_reason)
     WHERE id = ?`,
    )
    .run(
      status,
      startedAt ?? null,
      finishedAt ?? null,
      patch.error ?? null,
      patch.superseded_by ?? null,
      patch.cancel_reason ?? null,
      id,
    );
}

export function getJob(id: string): JobRow | undefined {
  return getAppDb().prepare<JobRow>(`SELECT * FROM jobs WHERE id = ?`).get(id);
}

export function listJobs(
  filter: { status?: string; repo?: string } = {},
): JobRow[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.repo) {
    clauses.push("repo = ?");
    params.push(filter.repo);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return getAppDb()
    .prepare<JobRow>(`SELECT * FROM jobs ${where} ORDER BY created_at DESC`)
    .all(...params);
}

/** The order queued jobs start in: every other job before any init, the
 * others oldest first, inits the most active repository first (`recentPulls`
 * in the job's arguments, none counts as 0) and then oldest first. */
const START_ORDER = `type = 'init' ASC,
  CASE WHEN type = 'init'
    THEN COALESCE(json_extract(args, '$.recentPulls'), 0) END DESC,
  created_at ASC, rowid ASC`;

/** Queued jobs in the order they start, a page at a time. The scheduler reads
 * a page, not the whole queue, so a long queue does not cost a full read on
 * every pass. */
export function listQueuedInStartOrder(
  limit: number,
  offset: number,
): JobRow[] {
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs WHERE status = 'queued'
       ORDER BY ${START_ORDER} LIMIT ? OFFSET ?`,
    )
    .all(limit, offset);
}

export function listQueuedInits(): JobRow[] {
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs WHERE status = 'queued' AND type = 'init'
       ORDER BY ${START_ORDER}`,
    )
    .all();
}

export function countQueuedJobs(): number {
  return (
    getAppDb()
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'`,
      )
      .get()?.n ?? 0
  );
}

/** The queued job for this (repo, PR), if any, the unique partial index
 * guarantees there is at most one. */
export function getQueuedJob(
  repo: string,
  prNumber: number,
): JobRow | undefined {
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs
     WHERE repo = ? AND pr_number = ? AND status = 'queued'
       AND (queue_key = ? OR (queue_key IS NULL AND type = 'review'))`,
    )
    .get(repo, prNumber, `review:${repo}:${prNumber}`);
}

export function getQueuedJobByKey(queueKey: string): JobRow | undefined {
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs WHERE queue_key = ? AND status = 'queued'`,
    )
    .get(queueKey);
}

export function getRunningJobByKey(queueKey: string): JobRow | undefined {
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs WHERE queue_key = ? AND status = 'running' LIMIT 1`,
    )
    .get(queueKey);
}

export function listJobsByQueueKey(
  queueKey: string,
  statuses: string[],
): JobRow[] {
  if (statuses.length === 0) return [];
  const placeholders = statuses.map(() => "?").join(", ");
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs WHERE queue_key = ? AND status IN (${placeholders})
     ORDER BY created_at ASC`,
    )
    .all(queueKey, ...statuses);
}

export function getOldestQueuedJob(): JobRow | undefined {
  return getAppDb()
    .prepare<JobRow>(
      `SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`,
    )
    .get();
}

/** Atomically queued -> running. Returns false if someone else claimed it
 * first (or it was superseded/canceled in the meantime), the caller must
 * not assume a claim it did not win. */
export function claimJob(id: string): boolean {
  const db = getAppDb();
  db.prepare(
    `UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'`,
  ).run(nowIso(), id);
  return db.changes > 0;
}

/** A job that ran outside `serve`, from the CLI, written once it is over so
 * the Activity list shows it. It is never written as queued or running: a
 * `serve` that starts later must not take it for an interrupted job of its
 * own and run it again. */
export function insertFinishedJob(row: {
  id: string;
  type: string;
  repo: string;
  prNumber?: number;
  args?: unknown;
  status: "done" | "failed" | "canceled";
  startedAt: string;
  error?: string;
}): void {
  const now = nowIso();
  getAppDb()
    .prepare(
      `INSERT INTO jobs
       (id, type, repo, pr_number, status, args, created_at, started_at, finished_at, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.type,
      row.repo,
      row.prNumber ?? null,
      row.status,
      JSON.stringify(row.args ?? {}),
      row.startedAt,
      row.startedAt,
      now,
      row.error ?? null,
    );
}
