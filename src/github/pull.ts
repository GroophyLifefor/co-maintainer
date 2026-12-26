import type { GitHubClient } from "../types.ts";

/** A repository as a pull request's head or base names it. GitHub sends
 * `null` for the head repository once a fork is deleted. */
export type GitHubPullRepo = {
  full_name?: string;
};

/** One end of a pull request: the branch, its commit and its repository. */
export type GitHubPullRef = {
  sha?: string;
  ref?: string;
  repo?: GitHubPullRepo | null;
};

/** The fields of GitHub's "get a pull request" answer that the code reads.
 * Every field is optional: test fakes and the sim answer with part of it,
 * and each reader keeps the fallback it had before the answer was typed. */
export type GitHubPull = {
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  updated_at?: string;
  user?: { login?: string } | null;
  author_association?: string;
  labels?: { name?: string }[];
  head?: GitHubPullRef;
  base?: GitHubPullRef;
  additions?: number;
  deletions?: number;
  changed_files?: number;
};

/** `GET repos/{repo}/pulls/{number}`. `repo` is `owner/name`. Errors are the
 * client's own, unchanged. */
export async function getPull(
  client: GitHubClient,
  repo: string,
  number: number,
): Promise<GitHubPull> {
  return await client.request<GitHubPull>(`repos/${repo}/pulls/${number}`);
}
