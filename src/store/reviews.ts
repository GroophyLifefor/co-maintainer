import { getAppDb } from "./app_db.ts";
import { canList, repoScopeSql } from "../util/repo_scope.ts";
import { resolveEarlierFailures } from "./failures.ts";
import { nowIso } from "../util/time.ts";
import type { ReviewRow } from "./rows.ts";
import { prCoverageGaps } from "./subjects.ts";

export function insertRemoteReview(row: {
  id: string;
  subjectId: string;
  repo: string;
  branch: string;
  tokenId: string;
  tokenName: string;
  jobId: string;
  scope: string;
  model: string;
}): void {
  getAppDb()
    .prepare(
      `INSERT INTO reviews
       (id, kind, subject_id, repo, pr_number, branch, token_id, token_name,
        job_id, head_sha, base_sha, scope, model, status, created_at, round,
        cost_status, cost_note, billed_to)
     VALUES (?, 'remote', ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, 'queued', ?, 1,
        'unknown', 'not_recorded', 'server')`,
    )
    .run(
      row.id,
      row.subjectId,
      row.repo,
      row.branch,
      row.tokenId,
      row.tokenName,
      row.jobId,
      row.scope,
      row.model,
      nowIso(),
    );
}

export function insertReview(row: {
  id: string;
  repo: string;
  prNumber: number;
  jobId: string;
  headSha: string;
  baseSha: string;
  scope: string;
  model: string;
  trigger?: string;
  round?: number;
  subjectId?: string;
  guideBuiltAt?: string | null;
}): void {
  getAppDb()
    .prepare(
      `INSERT INTO reviews
       (id, kind, subject_id, repo, pr_number, job_id, head_sha, base_sha, scope, model,
        status, created_at, round, "trigger", guide_built_at,
        cost_status, cost_note, billed_to)
     VALUES (?, 'pr', ?, ?, ?, ?, ?, ?, ?, ?, 'drafting', ?, ?, ?, ?,
        'unknown', 'not_recorded', 'server')`,
    )
    .run(
      row.id,
      row.subjectId ?? null,
      row.repo,
      row.prNumber,
      row.jobId,
      row.headSha,
      row.baseSha,
      row.scope,
      row.model,
      nowIso(),
      row.round ?? 1,
      row.trigger ?? null,
      row.guideBuiltAt ?? null,
    );
}

/** Written immediately before and after the `POST .../reviews` call, with
 * nothing else run between either write and the call. */
export function setReviewStatus(
  id: string,
  status: ReviewRow["status"],
  patch: Partial<
    Pick<
      ReviewRow,
      | "posted_review_id"
      | "findings_count"
      | "tokens_in"
      | "tokens_out"
      | "cost"
      | "cost_status"
      | "cost_note"
      | "billed_to"
      | "duration_ms"
      | "check_run_id"
      | "posted_fallback"
      | "open_count"
      | "closed_count"
      | "subject_id"
      | "guide_built_at"
      | "note_comment_id"
      | "missing_files"
    >
  > = {},
): void {
  getAppDb()
    .prepare(
      `UPDATE reviews SET status = ?,
       posted_review_id = COALESCE(?, posted_review_id),
       findings_count = COALESCE(?, findings_count),
       open_count = COALESCE(?, open_count),
       closed_count = COALESCE(?, closed_count),
       tokens_in = COALESCE(?, tokens_in),
       tokens_out = COALESCE(?, tokens_out),
       cost = COALESCE(?, cost),
       cost_status = COALESCE(?, cost_status),
       cost_note = CASE WHEN ? THEN ? ELSE cost_note END,
       billed_to = COALESCE(?, billed_to),
       duration_ms = COALESCE(?, duration_ms),
       check_run_id = COALESCE(?, check_run_id),
       posted_fallback = COALESCE(?, posted_fallback),
       subject_id = COALESCE(?, subject_id),
       guide_built_at = COALESCE(?, guide_built_at),
       note_comment_id = COALESCE(?, note_comment_id),
       missing_files = COALESCE(?, missing_files)
     WHERE id = ?`,
    )
    .run(
      status,
      patch.posted_review_id ?? null,
      patch.findings_count ?? null,
      patch.open_count ?? null,
      patch.closed_count ?? null,
      patch.tokens_in ?? null,
      patch.tokens_out ?? null,
      patch.cost ?? null,
      patch.cost_status ?? null,
      // `cost_note` travels with `cost_status`: when the status changes to
      // known, the note (e.g. a stale "not recorded yet") must clear to
      // null, which `COALESCE(?, cost_note)` cannot do since a provided
      // `null` and an omitted field bind the same way. The flag makes the
      // two cases distinguishable.
      patch.cost_status !== undefined,
      patch.cost_note ?? null,
      patch.billed_to ?? null,
      patch.duration_ms ?? null,
      patch.check_run_id ?? null,
      patch.posted_fallback ?? null,
      patch.subject_id ?? null,
      patch.guide_built_at ?? null,
      patch.note_comment_id ?? null,
      patch.missing_files ?? null,
      id,
    );
  // A posted review resolves the earlier failures of its pull request.
  if (status === "posted") resolveEarlierFailures(id);
}

/** The failure note another attempt already left for this exact push, so a
 * retry edits that note rather than opening a second one. */
export function findNoteCommentId(
  repo: string,
  prNumber: number,
  headSha: string | null,
): string | undefined {
  if (!headSha) return undefined;
  return getAppDb()
    .prepare<{ note_comment_id: string }>(
      `SELECT note_comment_id FROM reviews
     WHERE repo = ? AND pr_number = ? AND head_sha = ? AND note_comment_id IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    )
    .get(repo, prNumber, headSha)?.note_comment_id;
}

export function setReviewScope(
  id: string,
  scope: string,
  baseSha: string,
): void {
  getAppDb()
    .prepare(`UPDATE reviews SET scope = ?, base_sha = ? WHERE id = ?`)
    .run(scope, baseSha, id);
}

/** A review rerun after a restart found a newer head: the row moves to it,
 * and its check run, which belongs to the old commit, is let go. */
export function setReviewHead(
  id: string,
  headSha: string,
  baseSha: string,
  scope: string,
): void {
  getAppDb()
    .prepare(
      `UPDATE reviews SET head_sha = ?, base_sha = ?, scope = ?, check_run_id = NULL WHERE id = ?`,
    )
    .run(headSha, baseSha, scope, id);
}

export function getReview(id: string): ReviewRow | undefined {
  return getAppDb()
    .prepare<ReviewRow>(`SELECT * FROM reviews WHERE id = ?`)
    .get(id);
}

export function getReviewByJobId(jobId: string): ReviewRow | undefined {
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT * FROM reviews WHERE job_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(jobId);
}

/** Newest round first. The PR detail page reads this directly. */
export function listReviewsForPr(repo: string, prNumber: number): ReviewRow[] {
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT * FROM reviews WHERE repo = ? AND pr_number = ? ORDER BY round DESC, created_at DESC`,
    )
    .all(repo, prNumber);
}

export function latestPostedReview(
  repo: string,
  prNumber: number,
): ReviewRow | undefined {
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT * FROM reviews
     WHERE repo = ? AND pr_number = ? AND status = 'posted'
     ORDER BY round DESC, created_at DESC LIMIT 1`,
    )
    .get(repo, prNumber);
}

/** The newest posted review whose findings stand. A round that could not
 * read the changes since the last one reviewed nothing and stores no
 * findings, so the findings still open are the ones of the round before it.
 * Such a round is on the pull request's record as a `difference` gap with
 * its round and head until a whole-pr round, which is newer, clears it. */
export function latestFindingsReview(
  repo: string,
  prNumber: number,
): ReviewRow | undefined {
  const unread = new Set(
    prCoverageGaps(repo, prNumber)
      .filter((gap) => gap.kind === "difference")
      .map((gap) => `${gap.round}:${gap.head}`),
  );
  const posted = getAppDb()
    .prepare<ReviewRow>(
      `SELECT * FROM reviews
     WHERE repo = ? AND pr_number = ? AND status = 'posted'
     ORDER BY round DESC, created_at DESC`,
    )
    .all(repo, prNumber);
  return posted.find((row) => !unread.has(`${row.round}:${row.head_sha}`));
}

/** The startup sweep's candidates: per App pull request reviewed since
 * `sinceIso`, its newest row. Newest first, at most `limit`. */
export function latestPrReviewsSince(
  sinceIso: string,
  limit: number,
): ReviewRow[] {
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT r.* FROM reviews r
        WHERE r.kind = 'pr' AND r.pr_number IS NOT NULL AND r.created_at >= ?
          AND r.id = (
            SELECT r2.id FROM reviews r2
             WHERE r2.kind = 'pr' AND r2.repo = r.repo AND r2.pr_number = r.pr_number
             ORDER BY r2.round DESC, r2.created_at DESC LIMIT 1)
        ORDER BY r.created_at DESC LIMIT ?`,
    )
    .all(sinceIso, limit);
}

/** Whether any review row, in any status, exists for this head. */
export function hasReviewForHead(
  repo: string,
  prNumber: number,
  headSha: string,
): boolean {
  return (
    getAppDb()
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM reviews WHERE repo = ? AND pr_number = ? AND head_sha = ?`,
      )
      .get(repo, prNumber, headSha)!.n > 0
  );
}

/** `cost` adds up only the costs that are known and billed to the server.
 * A review with an unknown cost is counted in `unknownCount` instead of
 * being added as zero. `knownCount` tells "no cost yet" apart from "every
 * review cost exactly $0". BYOK is kept apart, never inside `cost`. */
export type CostTotals = {
  cost: number;
  knownCount: number;
  unknownCount: number;
  byokUsd: number;
  byokKnownCount: number;
  byokUnknownCount: number;
};

const COST_STATUS = `COALESCE(cost_status, CASE WHEN cost IS NULL THEN 'unknown' ELSE 'known' END)`;
const BILLED = `COALESCE(billed_to, 'server')`;
const bucket = (status: string, billed: string, value: string) =>
  `COALESCE(SUM(CASE WHEN ${COST_STATUS} = '${status}' AND ${BILLED} = '${billed}' THEN ${value} END), 0)`;

/** The six figures of `CostTotals`, ready to sit in any SELECT list. */
const COST_COLUMNS = `${bucket("known", "server", "cost")} AS cost,
      ${bucket("known", "server", "1")} AS knownCount,
      ${bucket("unknown", "server", "1")} AS unknownCount,
      ${bucket("known", "byok", "cost")} AS byokUsd,
      ${bucket("known", "byok", "1")} AS byokKnownCount,
      ${bucket("unknown", "byok", "1")} AS byokUnknownCount`;

function asCostTotals(row: Partial<CostTotals> | undefined): CostTotals {
  return {
    cost: Number(row?.cost ?? 0),
    knownCount: Number(row?.knownCount ?? 0),
    unknownCount: Number(row?.unknownCount ?? 0),
    byokUsd: Number(row?.byokUsd ?? 0),
    byokKnownCount: Number(row?.byokKnownCount ?? 0),
    byokUnknownCount: Number(row?.byokUnknownCount ?? 0),
  };
}

export type ReviewStats = CostTotals & {
  /** Every review row, failed attempts included. */
  reviews: number;
  /** What every page calls "reviews": the rounds that did not fail. The
   * overview, the home list and Usage all count with this one figure. */
  completed: number;
  notPosted: number;
  pullRequests: number;
  findings: number;
  tokensIn: number;
  tokensOut: number;
  failed: number;
  avgDurationMs: number;
};

/** Every aggregate the dashboard reads comes from this one column list, so a
 * new figure lands on the totals, the per repo table and the trend window at
 * the same time. */
const STATS_COLUMNS = `COUNT(*) AS reviews,
      COALESCE(SUM(status NOT IN ('failed', 'canceled', 'aborted', 'queued', 'drafting')), 0) AS completed,
      COALESCE(SUM(status = 'not_posted'), 0) AS notPosted,
      COUNT(DISTINCT pr_number) AS pullRequests,
      COALESCE(SUM(findings_count), 0) AS findings,
      ${COST_COLUMNS},
      COALESCE(SUM(tokens_in), 0) AS tokensIn,
      COALESCE(SUM(tokens_out), 0) AS tokensOut,
      COALESCE(SUM(status = 'failed'), 0) AS failed,
      COALESCE(AVG(duration_ms), 0) AS avgDurationMs`;

function asStats(row: Partial<ReviewStats> | undefined): ReviewStats {
  return {
    reviews: Number(row?.reviews ?? 0),
    completed: Number(row?.completed ?? 0),
    notPosted: Number(row?.notPosted ?? 0),
    pullRequests: Number(row?.pullRequests ?? 0),
    findings: Number(row?.findings ?? 0),
    ...asCostTotals(row),
    tokensIn: Number(row?.tokensIn ?? 0),
    tokensOut: Number(row?.tokensOut ?? 0),
    failed: Number(row?.failed ?? 0),
    avgDurationMs: Number(row?.avgDurationMs ?? 0),
  };
}

/** What the Usage filters narrow every figure to: one repository, the
 * pull requests one person opened, or both. The author comes from
 * `pull_titles`, so a review with no known author is left out when an
 * author is asked for. */
export type UsageScope = { repo?: string; author?: string };

function scopeWhere(scope: UsageScope): {
  sql: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];
  const visible = repoScopeSql("reviews.repo");
  if (visible.clause) {
    clauses.push(visible.clause);
    params.push(...visible.params);
  }
  if (scope.repo) {
    clauses.push("reviews.repo = ?");
    params.push(scope.repo);
  }
  if (scope.author) {
    clauses.push(
      `EXISTS (SELECT 1 FROM pull_titles t WHERE t.repo = reviews.repo
        AND t.pr_number = reviews.pr_number AND t.author = ?)`,
    );
    params.push(scope.author);
  }
  return {
    sql: clauses.map((clause) => ` AND ${clause}`).join(""),
    params,
  };
}

/** `untilIso` is exclusive, which is what lets the trend row ask for the
 * window before the one on screen without double counting its edge. */
export function reviewStats(
  sinceIso: string,
  repo?: string,
  untilIso?: string,
  author?: string,
): ReviewStats {
  // Every kind of review, so the repository overview and Usage show the same
  // cost for the same repository and range.
  const where = ["created_at >= ?"];
  const params: (string | number)[] = [sinceIso];
  if (untilIso) {
    where.push("created_at < ?");
    params.push(untilIso);
  }
  const scope = scopeWhere({ repo, author });
  return asStats(
    getAppDb()
      .prepare<ReviewStats>(
        `SELECT ${STATS_COLUMNS} FROM reviews WHERE ${where.join(" AND ")}${scope.sql}`,
      )
      .get(...params, ...scope.params),
  );
}

export function reviewStatsByRepo(
  sinceIso: string,
  usage: UsageScope = {},
): (ReviewStats & { repo: string })[] {
  const scope = scopeWhere(usage);
  return getAppDb()
    .prepare<ReviewStats & { repo: string }>(
      `SELECT repo, ${STATS_COLUMNS}
     FROM reviews WHERE created_at >= ?${scope.sql}
     GROUP BY repo
     ORDER BY cost DESC`,
    )
    .all(sinceIso, ...scope.params)
    .map((row) => ({ ...asStats(row), repo: row.repo }));
}

export type ReviewKindBucket =
  | "posted"
  | "not_posted"
  | "failed"
  | "canceled"
  | "running"
  | "push"
  | "cli"
  | "local";

/** Runs and cost per kind of review, for the Usage "By kind" table. A CLI
 * (remote) review and a push review are each their own bucket whatever their
 * status, a stopped review is not counted as posted, and every bucket is
 * present, zero when nothing ran. */
export function reviewStatsByKind(
  sinceIso: string,
  usage: UsageScope = {},
): (CostTotals & { kind: ReviewKindBucket; runs: number })[] {
  const scope = scopeWhere(usage);
  const rows = getAppDb()
    .prepare<CostTotals & { kind: string; runs: number }>(
      `SELECT CASE
          WHEN kind = 'remote' THEN 'cli'
          WHEN kind IN ('local', 'cli_pr') THEN 'local'
          WHEN kind = 'push' THEN 'push'
          WHEN status = 'failed' THEN 'failed'
          WHEN status IN ('canceled', 'aborted') THEN 'canceled'
          WHEN status IN ('queued', 'drafting') THEN 'running'
          WHEN status = 'not_posted' THEN 'not_posted'
          ELSE 'posted' END AS kind,
        COUNT(*) AS runs,
        ${COST_COLUMNS}
     FROM reviews WHERE created_at >= ?${scope.sql}
     GROUP BY 1`,
    )
    .all(sinceIso, ...scope.params);
  return (
    [
      "posted",
      "not_posted",
      "failed",
      "canceled",
      "running",
      "push",
      "cli",
      "local",
    ] as const
  ).map((kind) => {
    const row = rows.find((r) => r.kind === kind);
    return { ...asCostTotals(row), kind, runs: Number(row?.runs ?? 0) };
  });
}

export type DayStats = CostTotals & {
  day: string;
  reviews: number;
  findings: number;
};

export function reviewStatsByDay(
  sinceIso: string,
  usage: UsageScope = {},
): DayStats[] {
  const scope = scopeWhere(usage);
  return getAppDb()
    .prepare(
      `SELECT substr(created_at, 1, 10) AS day,
        COUNT(*) AS reviews,
        COALESCE(SUM(findings_count), 0) AS findings,
        ${COST_COLUMNS}
     FROM reviews WHERE created_at >= ?${scope.sql}
     GROUP BY day
     ORDER BY day`,
    )
    .all(sinceIso, ...scope.params)
    .map((row) => {
      const value = row as DayStats;
      return {
        day: value.day,
        reviews: Number(value.reviews),
        findings: Number(value.findings),
        ...asCostTotals(value),
      };
    });
}

export function reviewStatsByModel(
  sinceIso: string,
  usage: UsageScope = {},
): (ReviewStats & { model: string })[] {
  const scope = scopeWhere(usage);
  return getAppDb()
    .prepare<ReviewStats & { model: string }>(
      `SELECT model, ${STATS_COLUMNS}
     FROM reviews WHERE created_at >= ?${scope.sql}
     GROUP BY model
     ORDER BY cost DESC`,
    )
    .all(sinceIso, ...scope.params)
    .map((row) => ({ ...asStats(row), model: row.model }));
}

export function listRecentReviews(limit: number, offset = 0): ReviewRow[] {
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT * FROM reviews ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(limit, offset);
}

export function countReviews(): number {
  return Number(
    getAppDb().prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM reviews`).get()
      ?.n ?? 0,
  );
}

export type PullSummary = CostTotals & {
  pr_number: number;
  last_reviewed: string;
  findings: number;
  review_count: number;
};

export function listPullSummaries(
  repo: string,
  limit: number,
  offset: number,
): { items: PullSummary[]; total: number } {
  const total = Number(
    getAppDb()
      .prepare<{ n: number }>(
        `SELECT COUNT(DISTINCT pr_number) AS n FROM reviews WHERE repo = ? AND pr_number IS NOT NULL`,
      )
      .get(repo)?.n ?? 0,
  );
  const items = getAppDb()
    .prepare<PullSummary>(
      `SELECT pr_number,
        MAX(created_at) AS last_reviewed,
        COALESCE(SUM(findings_count), 0) AS findings,
        ${COST_COLUMNS},
        COUNT(*) AS review_count
     FROM reviews WHERE repo = ? AND pr_number IS NOT NULL
     GROUP BY pr_number
     ORDER BY last_reviewed DESC
     LIMIT ? OFFSET ?`,
    )
    .all(repo, limit, offset);
  return {
    items: items.map((item) => ({ ...item, ...asCostTotals(item) })),
    total,
  };
}

export function listRemoteReviewsForRepo(
  repo: string,
  limit: number,
  offset = 0,
  sinceIso?: string,
): ReviewRow[] {
  if (sinceIso) {
    return getAppDb()
      .prepare<ReviewRow>(
        `SELECT * FROM reviews
       WHERE repo = ? AND kind = 'remote' AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      )
      .all(repo, sinceIso, limit, offset);
  }
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT * FROM reviews
     WHERE repo = ? AND kind = 'remote'
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`,
    )
    .all(repo, limit, offset);
}

export function remoteTokenUsageSince(
  tokenId: string,
  sinceIso: string,
): CostTotals & { reviews: number } {
  const row = getAppDb()
    .prepare<CostTotals & { reviews: number }>(
      `SELECT COUNT(*) AS reviews, ${COST_COLUMNS}
     FROM reviews
     WHERE token_id = ? AND kind = 'remote' AND created_at >= ?`,
    )
    .get(tokenId, sinceIso);
  return {
    reviews: Number(row?.reviews ?? 0),
    ...asCostTotals(row),
  };
}

export function reviewStatsByRemoteToken(
  sinceIso: string,
  usage: UsageScope = {},
): (CostTotals & {
  tokenId: string;
  tokenName: string;
  reviews: number;
  findings: number;
})[] {
  const scope = scopeWhere(usage);
  return getAppDb()
    .prepare<
      CostTotals & {
        token_id: string;
        token_name: string;
        reviews: number;
        findings: number;
      }
    >(
      `SELECT token_id, token_name,
            COUNT(*) AS reviews,
            ${COST_COLUMNS},
            COALESCE(SUM(findings_count), 0) AS findings
     FROM reviews
     WHERE kind = 'remote' AND created_at >= ? AND token_id IS NOT NULL${scope.sql}
     GROUP BY token_id, token_name
     ORDER BY cost DESC`,
    )
    .all(sinceIso, ...scope.params)
    .map((row) => ({
      tokenId: row.token_id,
      tokenName: row.token_name,
      reviews: Number(row.reviews),
      ...asCostTotals(row),
      findings: Number(row.findings),
    }));
}

export function listLatestReviewsForRepo(
  repo: string,
  limit: number,
): ReviewRow[] {
  return getAppDb()
    .prepare<ReviewRow>(
      `SELECT r.* FROM reviews r
     INNER JOIN (
       SELECT pr_number, MAX(created_at) AS t
       FROM reviews WHERE repo = ?
       GROUP BY pr_number
     ) latest
       ON r.repo = ? AND r.pr_number = latest.pr_number AND r.created_at = latest.t
     ORDER BY r.created_at DESC
     LIMIT ?`,
    )
    .all(repo, repo, limit);
}

/** One review for the Usage export, with the pull request author. */
export type UsageExportRow = {
  created_at: string;
  repo: string;
  pr_number: number | null;
  author: string | null;
  kind: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
  cost: number | null;
  cost_status: "known" | "unknown" | null;
  billed_to: "server" | "byok" | null;
  findings_count: number;
  status: string;
  branch: string | null;
  /** What the review's extensions cost, part of `cost`. */
  extensions_cost: number | null;
};

/** Every review the Usage page counts for a range and its filters, oldest
 * first, the rows its Export button downloads. */
export function listUsageReviews(
  sinceIso: string,
  usage: UsageScope = {},
): UsageExportRow[] {
  const scope = scopeWhere(usage);
  return getAppDb()
    .prepare<UsageExportRow>(
      `SELECT reviews.created_at, reviews.repo, reviews.pr_number, p.author,
        reviews.kind, reviews.model, reviews.tokens_in, reviews.tokens_out,
        reviews.cost, reviews.cost_status, reviews.billed_to,
        reviews.findings_count, reviews.status, reviews.branch,
        (SELECT SUM(e.cost) FROM extension_results e WHERE e.review_id = reviews.id)
          AS extensions_cost
     FROM reviews
     LEFT JOIN pull_titles p
       ON p.repo = reviews.repo AND p.pr_number = reviews.pr_number
     WHERE reviews.created_at >= ?${scope.sql}
     ORDER BY reviews.created_at, reviews.id`,
    )
    .all(sinceIso, ...scope.params);
}

/** The repositories and authors the Usage filters offer for a range. */
export function usageChoices(sinceIso: string): {
  repos: string[];
  authors: string[];
} {
  const db = getAppDb();
  const visible = repoScopeSql("r.repo");
  return {
    repos: db
      .prepare<{ repo: string }>(
        `SELECT DISTINCT repo FROM reviews WHERE created_at >= ? ORDER BY repo`,
      )
      .all(sinceIso)
      .map((row) => row.repo)
      .filter(canList),
    authors: db
      .prepare<{ author: string }>(
        `SELECT DISTINCT p.author AS author FROM reviews r
         INNER JOIN pull_titles p ON p.repo = r.repo AND p.pr_number = r.pr_number
         WHERE r.created_at >= ? AND p.author IS NOT NULL
           AND ${visible.clause ?? "1"}
         ORDER BY p.author COLLATE NOCASE`,
      )
      .all(sinceIso, ...visible.params)
      .map((row) => row.author),
  };
}
