import type { Json } from "../types.ts";
import type { GitHubPull } from "../github/pull.ts";
import {
  normalizePath,
  type Revision,
  type RevisionFile,
  type RevisionFileStatus,
} from "../review/revision.ts";

/** The most files GitHub's compare endpoint lists. It does not say that it
 * left some out, so an answer this long may be a cut one. */
export const COMPARE_FILE_CAP = 300;

function githubStatus(raw: string): RevisionFileStatus {
  if (raw === "added") return "added";
  if (raw === "removed") return "removed";
  if (raw.startsWith("renamed")) return "renamed";
  return "modified";
}

export function githubFileToRevisionFile(file: Json): RevisionFile {
  const path = normalizePath(String(file.filename ?? ""));
  const status = githubStatus(String(file.status ?? "modified"));
  const additions = Number(file.additions ?? 0);
  const deletions = Number(file.deletions ?? 0);
  const patch = String(file.patch ?? "");
  // GitHub omits large text patches. Do not treat that as binary.
  const binary = false;
  return {
    path,
    previousPath: file.previous_filename
      ? normalizePath(String(file.previous_filename))
      : null,
    status,
    binary,
    additions,
    deletions,
    patch,
  };
}

export function githubPullRequestToRevision(
  files: Json[],
  pr: GitHubPull,
  baseLabel: string,
): Revision {
  return {
    files: files.map((file) => githubFileToRevisionFile(file as Json)),
    title: pr.title ?? "",
    description: pr.body ?? "",
    baseLabel,
    producer: "github",
  };
}
