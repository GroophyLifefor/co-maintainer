/** The commit half of probe: the history's real size, and as much of its
 * newest end as the recommendation needs. A large repository is not paged to
 * the end: the total comes from one GraphQL call, and the newest commits are
 * read until the commit-convention ratios settle or the cap is reached. */
import { graphql, hasGraphql } from "../github/graphql.ts";
import { commitWindowSettled } from "../knowledge/probe.ts";
import { log } from "../util/log.ts";
import type { GitHubClient, Json } from "../types.ts";

/** The most commits probe reads. A history this size or smaller is read
 * whole, so its report is exact. */
export const PROBE_COMMIT_CAP = 3_000;
const PAGE_SIZE = 100;

export type ProbeCommits = {
  /** The newest commits, newest first. */
  commits: Json[];
  /** How many commits the history has. At least `commits.length`. */
  total: number;
};

/** The default branch's commit count in one GraphQL call, or undefined when
 * GraphQL cannot say. A branch with no commit counts as 0. */
async function historyTotal(
  client: GitHubClient,
  repo: string,
  branch: string,
): Promise<number | undefined> {
  if (!hasGraphql(client)) return undefined;
  const [owner, name] = repo.split("/");
  if (!owner || !name) return undefined;
  try {
    const data = await graphql<{
      repository?: {
        ref?: { target?: { history?: { totalCount?: number } } } | null;
      } | null;
    }>(
      client,
      `
        query ($owner: String!, $name: String!, $ref: String!) {
          repository(owner: $owner, name: $name) {
            ref(qualifiedName: $ref) {
              target {
                ... on Commit {
                  history {
                    totalCount
                  }
                }
              }
            }
          }
        }
      `,
      { owner, name, ref: `refs/heads/${branch}` },
    );
    if (data.repository?.ref === null) return 0;
    const count = data.repository?.ref?.target?.history?.totalCount;
    return typeof count === "number" && Number.isFinite(count)
      ? count
      : undefined;
  } catch (error) {
    log(
      "github",
      `counting commits with GraphQL failed, reading the whole history: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** GitHub answers 409 "Git Repository is empty" for a repository with no
 * commit yet. That is an empty history, not a failed probe. */
function emptyRepository(error: unknown): boolean {
  return (error as { status?: number }).status === 409;
}

export async function readProbeCommits(
  client: GitHubClient,
  repo: string,
  meta: Json,
  say: (message: string) => void,
  cap: number = PROBE_COMMIT_CAP,
): Promise<ProbeCommits> {
  const branch = String(meta.default_branch ?? "main");
  const name =
    typeof meta.full_name === "string" && meta.full_name
      ? meta.full_name
      : repo;
  const endpoint = `repos/${repo}/commits?sha=${encodeURIComponent(branch)}`;
  const total = await historyTotal(client, name, branch);
  if (total === 0) return { commits: [], total: 0 };

  const progress = (page: number, fetched: number) => {
    // One line per page buried the summary: 62 lines for 6,000 commits.
    if (page === 1 || page % 20 === 0) {
      say(`commit history · page ${page} · fetched ${fetched}`);
    }
  };
  try {
    // Without a total the report cannot be exact, so the whole history is
    // read. With one, only a history above the cap is read in part.
    if (total === undefined || total <= cap) {
      const commits = await client.pages<Json>(endpoint, undefined, progress);
      return { commits, total: Math.max(total ?? 0, commits.length) };
    }
    const commits: Json[] = [];
    for (let page = 1; ; page++) {
      const items = await client.request<Json[]>(
        `${endpoint}&per_page=${PAGE_SIZE}&page=${page}`,
      );
      const list = Array.isArray(items) ? items : [];
      commits.push(...list);
      progress(page, commits.length);
      if (list.length < PAGE_SIZE) break;
      if (commits.length >= cap || commitWindowSettled(commits)) break;
    }
    return { commits, total: Math.max(total, commits.length) };
  } catch (error) {
    if (emptyRepository(error)) return { commits: [], total: 0 };
    throw error;
  }
}
