/** What stage one of a fork review hands to stage two.
 *
 * `scripts/fork_prepare.ts` writes it on the `pull_request` run, where the
 * fork can change the workflow and so every byte of it, and
 * `fork_review.ts` reads it on the `workflow_run` run. No imports: the script
 * runs from the action's own folder, with nothing installed. */

export const PULL_FILE = "pull.json";
export const FILES_FILE = "files.json";

export type ForkPull = { number: number; headSha: string };

/** The fields of GitHub's "list pull request files" a review reads. */
export function forkFiles(files: unknown[]): Record<string, unknown>[] {
  return files.map((value) => {
    const file = value as Record<string, unknown>;
    return {
      filename: file.filename,
      previous_filename: file.previous_filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes,
      patch: file.patch,
    };
  });
}
