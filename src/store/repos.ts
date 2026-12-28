import { getAppDb } from "./app_db.ts";
import { canList } from "../util/repo_scope.ts";
import { deleteDrift } from "./drift.ts";
import { nowIso } from "../util/time.ts";
import type { RepoRow } from "./rows.ts";

/** The review scope a repository starts with, however it is added. Both
 * inserts below name it, so the column default in the schema is never used and
 * a repository already stored keeps its own. */
const NEW_REPO_REVIEW_SCOPE = "smart";

export function activateRepo(
  fullName: string,
  installationId: number | undefined,
): void {
  getAppDb()
    .prepare(
      `INSERT INTO repos (full_name, installation_id, active, auto_review, review_scope, created_at)
     VALUES (?, ?, 1, 1, ?, ?)
     ON CONFLICT(full_name) DO UPDATE SET
       installation_id = excluded.installation_id, active = 1,
       removed_by_github_at = NULL, returned_at = NULL`,
    )
    .run(fullName, installationId ?? null, NEW_REPO_REVIEW_SCOPE, nowIso());
}

/** Adds a repository a CLI init built, unless it is already known (active,
 * or removed from the dashboard on purpose). It starts with automatic review
 * off: building knowledge from the CLI never opts a repository into posting
 * reviews. */
export function registerCliRepo(
  fullName: string,
  knowledgeBuiltAt?: string,
): boolean {
  const result = getAppDb()
    .prepare(
      `INSERT INTO repos (full_name, installation_id, active, auto_review, review_scope, created_at, added_from, knowledge_built_at)
     VALUES (?, NULL, 1, 0, ?, ?, 'cli', ?)
     ON CONFLICT(full_name) DO NOTHING`,
    )
    .run(fullName, NEW_REPO_REVIEW_SCOPE, nowIso(), knowledgeBuiltAt ?? null);
  return Number(result.changes) > 0;
}

/** Turned off from the dashboard: not GitHub's doing, so no notice when it
 * comes back. */
export function deactivateRepo(fullName: string): void {
  getAppDb()
    .prepare(
      `UPDATE repos SET active = 0, removed_by_github_at = NULL, returned_at = NULL WHERE full_name = ?`,
    )
    .run(fullName);
}

/** GitHub removed it. Only a repository that was on gets the mark, so one
 * turned off by hand stays unmarked. A return not resumed yet is forgotten. */
const OFF_BY_GITHUB = `active = 0,
  removed_by_github_at = CASE WHEN active = 1 THEN ? ELSE removed_by_github_at END,
  returned_at = NULL`;

export function deactivateRepoByGithub(fullName: string): void {
  getAppDb()
    .prepare(`UPDATE repos SET ${OFF_BY_GITHUB} WHERE full_name = ?`)
    .run(nowIso(), fullName);
}

export function deactivateReposForInstallation(installationId: number): void {
  getAppDb()
    .prepare(`UPDATE repos SET ${OFF_BY_GITHUB} WHERE installation_id = ?`)
    .run(nowIso(), installationId);
}

/** A repository GitHub removed is back in the installation. True when this
 * marked it, so the caller audits the return once. It stays off. */
export function markRepoReturned(fullName: string): boolean {
  const result = getAppDb()
    .prepare(
      `UPDATE repos SET returned_at = ?
        WHERE full_name = ? AND active = 0 AND removed_by_github_at IS NOT NULL AND returned_at IS NULL`,
    )
    .run(nowIso(), fullName);
  return Number(result.changes) === 1;
}

/** Repositories back in the installation and waiting to be resumed. */
export function listReturnedRepos(): RepoRow[] {
  return getAppDb()
    .prepare<RepoRow>(
      `SELECT * FROM repos WHERE active = 0 AND returned_at IS NOT NULL ORDER BY full_name`,
    )
    .all();
}

/** Turns a returned repository back on. False when it was not waiting. */
export function resumeRepo(fullName: string): boolean {
  const result = getAppDb()
    .prepare(
      `UPDATE repos SET active = 1, removed_by_github_at = NULL, returned_at = NULL
        WHERE full_name = ? AND active = 0 AND returned_at IS NOT NULL`,
    )
    .run(fullName);
  return Number(result.changes) === 1;
}

export function updateRepoSettings(
  fullName: string,
  patch: Partial<
    Pick<
      RepoRow,
      | "auto_review"
      | "review_scope"
      | "skip_drafts"
      | "skip_bots"
      | "use_codegraph"
      | "review_policy_json"
      | "watch_open_issues"
      | "watch_push_mode"
    >
  >,
): void {
  const fields = Object.keys(patch) as (keyof typeof patch)[];
  if (fields.length === 0) return;
  const set = fields.map((field) => `${field} = ?`).join(", ");
  getAppDb()
    .prepare(`UPDATE repos SET ${set} WHERE full_name = ?`)
    .run(
      ...fields.map((field) => patch[field] as unknown as string | number),
      fullName,
    );
}

export function markKnowledgeBuilt(fullName: string, baseSha: string): void {
  getAppDb()
    .prepare(
      `UPDATE repos SET knowledge_built_at = ?, knowledge_base_sha = ? WHERE full_name = ?`,
    )
    .run(nowIso(), baseSha, fullName);
  // The stored drift counts how far the repository moved past the previous
  // baseline, so a rebuild makes them meaningless rather than merely stale.
  deleteDrift(fullName);
}

/** Forgets the built knowledge: the stamp every review and the dashboard read
 * as "built", and the drift baseline that only meant anything against it. */
export function clearRepoKnowledge(fullName: string): void {
  getAppDb()
    .prepare(
      `UPDATE repos SET knowledge_built_at = NULL, knowledge_base_sha = NULL WHERE full_name = ?`,
    )
    .run(fullName);
  deleteDrift(fullName);
}

export function setInstallationId(
  fullName: string,
  installationId: number,
): void {
  getAppDb()
    .prepare(`UPDATE repos SET installation_id = ? WHERE full_name = ?`)
    .run(installationId, fullName);
}

/** The default branch, as the repository metadata or git named it. A blank
 * name is ignored so a bad answer never overwrites a good one. */
export function setDefaultBranch(fullName: string, branch: string): void {
  const name = branch.trim();
  if (!name) return;
  getAppDb()
    .prepare(`UPDATE repos SET default_branch = ? WHERE full_name = ?`)
    .run(name, fullName);
}

export function getRepo(fullName: string): RepoRow | undefined {
  return getAppDb()
    .prepare<RepoRow>(`SELECT * FROM repos WHERE full_name = ?`)
    .get(fullName);
}

/** Case-insensitive match on `repos.full_name`. */
export function findRepoByFullName(fullName: string): RepoRow | undefined {
  return getAppDb()
    .prepare<RepoRow>(`SELECT * FROM repos WHERE lower(full_name) = lower(?)`)
    .get(fullName);
}

export function listActiveRepos(): RepoRow[] {
  return getAppDb()
    .prepare<RepoRow>(`SELECT * FROM repos WHERE active = 1 ORDER BY full_name`)
    .all();
}

/** The active repositories a list may name to the signed in user. */
export function listVisibleRepos(): RepoRow[] {
  return listActiveRepos().filter((repo) => canList(repo.full_name));
}

export function listAllRepoRows(): RepoRow[] {
  return getAppDb().prepare<RepoRow>(`SELECT * FROM repos`).all();
}
