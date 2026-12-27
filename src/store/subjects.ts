import { getAppDb } from "./app_db.ts";
import { nowIso } from "../util/time.ts";
import type { RevisionFile } from "../review/revision.ts";
import type { CompanionRecord } from "../review/companions.ts";
import type { SubjectRevisionRow, SubjectRow } from "./rows.ts";
import {
  parseCoverageGaps,
  type CoverageGap,
} from "../review/coverage_gaps.ts";

export function getOrCreateRemoteSubject(
  repo: string,
  branch: string,
  tokenId: string,
): SubjectRow {
  const db = getAppDb();
  const existing = db
    .prepare<SubjectRow>(
      `SELECT * FROM subjects
     WHERE kind = 'remote' AND repo = ? AND branch = ? AND token_id = ?`,
    )
    .get(repo, branch, tokenId);
  if (existing) return existing;
  const row: SubjectRow = {
    id: crypto.randomUUID(),
    kind: "remote",
    repo,
    pr_number: null,
    branch,
    token_id: tokenId,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO subjects (id, kind, repo, pr_number, branch, token_id, created_at, updated_at)
     VALUES (?, 'remote', ?, NULL, ?, ?, ?, ?)`,
  ).run(row.id, repo, branch, tokenId, row.created_at, row.updated_at);
  return row;
}

export function deleteSubjectRevision(subjectId: string): void {
  getAppDb()
    .prepare(`DELETE FROM subject_revisions WHERE subject_id = ?`)
    .run(subjectId);
}

export function getOrCreatePrSubject(
  repo: string,
  prNumber: number,
): SubjectRow {
  const db = getAppDb();
  const existing = db
    .prepare<SubjectRow>(
      `SELECT * FROM subjects WHERE kind = 'pr' AND repo = ? AND pr_number = ?`,
    )
    .get(repo, prNumber);
  if (existing) return existing;
  const row: SubjectRow = {
    id: crypto.randomUUID(),
    kind: "pr",
    repo,
    pr_number: prNumber,
    branch: null,
    token_id: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO subjects (id, kind, repo, pr_number, branch, token_id, created_at, updated_at)
     VALUES (?, 'pr', ?, ?, NULL, NULL, ?, ?)`,
  ).run(row.id, repo, prNumber, row.created_at, row.updated_at);
  return row;
}

export function getSubjectRevision(
  subjectId: string,
): SubjectRevisionRow | undefined {
  return getAppDb()
    .prepare<SubjectRevisionRow>(
      `SELECT * FROM subject_revisions WHERE subject_id = ?`,
    )
    .get(subjectId);
}

export function saveSubjectRevision(input: {
  subjectId: string;
  reviewId: string;
  files: RevisionFile[];
  visiblePaths: string[];
  guideBuiltAt: string | null;
  /** The companions the review read. Left out or empty, the column is
   * NULL. */
  companions?: CompanionRecord[];
}): void {
  const createdAt = nowIso();
  getAppDb()
    .prepare(
      `INSERT INTO subject_revisions
       (subject_id, review_id, files_json, visible_paths_json, guide_built_at, created_at, companions_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subject_id) DO UPDATE SET
       review_id = excluded.review_id,
       files_json = excluded.files_json,
       visible_paths_json = excluded.visible_paths_json,
       guide_built_at = excluded.guide_built_at,
       created_at = excluded.created_at,
       companions_json = excluded.companions_json`,
    )
    .run(
      input.subjectId,
      input.reviewId,
      JSON.stringify(input.files),
      JSON.stringify(input.visiblePaths),
      input.guideBuiltAt,
      createdAt,
      input.companions?.length ? JSON.stringify(input.companions) : null,
    );
  getAppDb()
    .prepare(`UPDATE subjects SET updated_at = ? WHERE id = ?`)
    .run(createdAt, input.subjectId);
}

export function parseRevisionFiles(row: SubjectRevisionRow): RevisionFile[] {
  return JSON.parse(row.files_json) as RevisionFile[];
}

export function parseVisiblePaths(row: SubjectRevisionRow): Set<string> {
  return new Set(JSON.parse(row.visible_paths_json) as string[]);
}

/** The companions a stored revision recorded, `undefined` when it has
 * none. */
export function parseCompanionRecords(
  row: SubjectRevisionRow,
): CompanionRecord[] | undefined {
  if (!row.companions_json) return undefined;
  try {
    const parsed = JSON.parse(row.companions_json) as unknown;
    return Array.isArray(parsed) ? (parsed as CompanionRecord[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Who turned reviews off for this pull request, or `undefined` while they
 * are on. */
export function prReviewsOff(
  repo: string,
  prNumber: number,
): { at: string; by: string | null } | undefined {
  const row = getAppDb()
    .prepare<SubjectRow>(
      `SELECT * FROM subjects WHERE kind = 'pr' AND repo = ? AND pr_number = ?`,
    )
    .get(repo, prNumber);
  return row?.reviews_off_at
    ? { at: row.reviews_off_at, by: row.reviews_off_by ?? null }
    : undefined;
}

/** `/co-maintainer skip-this-pr` turns reviews off, `/co-maintainer review`
 * turns them back on (`by` null). */
export function setPrReviewsOff(
  repo: string,
  prNumber: number,
  by: string | null,
): void {
  const subject = getOrCreatePrSubject(repo, prNumber);
  getAppDb()
    .prepare(
      `UPDATE subjects SET reviews_off_at = ?, reviews_off_by = ?, updated_at = ? WHERE id = ?`,
    )
    .run(by === null ? null : nowIso(), by, nowIso(), subject.id);
}

/** What no round of this pull request has covered yet. */
export function getCoverageGaps(subjectId: string): CoverageGap[] {
  const row = getAppDb()
    .prepare<SubjectRow>(`SELECT * FROM subjects WHERE id = ?`)
    .get(subjectId);
  return parseCoverageGaps(row?.coverage_gaps_json);
}

export function setCoverageGaps(subjectId: string, gaps: CoverageGap[]): void {
  getAppDb()
    .prepare(
      `UPDATE subjects SET coverage_gaps_json = ?, updated_at = ? WHERE id = ?`,
    )
    .run(gaps.length ? JSON.stringify(gaps) : null, nowIso(), subjectId);
}

/** The record of a pull request by its number, empty when it has none. */
export function prCoverageGaps(repo: string, prNumber: number): CoverageGap[] {
  const row = getAppDb()
    .prepare<SubjectRow>(
      `SELECT * FROM subjects WHERE kind = 'pr' AND repo = ? AND pr_number = ?`,
    )
    .get(repo, prNumber);
  return parseCoverageGaps(row?.coverage_gaps_json);
}
