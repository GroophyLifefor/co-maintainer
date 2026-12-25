/** `add --org`: adds repositories of an organisation and queues their init.
 * The queue belongs to `serve`, which starts the inits two at a time. */
import { activateRepo, getRepo } from "../store/repos.ts";
import { canonicalRepoName } from "../util/repo_name.ts";
import { resolveInstallationId } from "./app_access.ts";
import { audit } from "./audit.ts";
import { enqueueSetup } from "./setup.ts";
import type { OrgRepo } from "./org_estimate.ts";

export type OrgAddResult = {
  added: number;
  /** Already added before this run. */
  skipped: number;
  queued: number;
  /** Added while a GitHub App is configured that is not installed on them. */
  withoutApp: string[];
};

/** True when the repository is added and turned on. Needs `app.db` open. */
export function isAdded(name: string): boolean {
  return Boolean(getRepo(canonicalRepoName(name))?.active);
}

/** Needs `app.db` open. */
export async function addOrgRepos(
  repos: OrgRepo[],
  options: { githubApp: boolean },
): Promise<OrgAddResult> {
  const result: OrgAddResult = {
    added: 0,
    skipped: 0,
    queued: 0,
    withoutApp: [],
  };
  for (const { name, recentPulls } of repos) {
    const repo = canonicalRepoName(name);
    if (isAdded(repo)) {
      result.skipped++;
      continue;
    }
    let installationId: number | undefined;
    if (options.githubApp) {
      // Not installed, or the App could not be asked: added all the same,
      // and named in the output.
      installationId = await resolveInstallationId(repo).catch(() => undefined);
      if (installationId === undefined) result.withoutApp.push(repo);
    }
    activateRepo(repo, installationId);
    audit("repo", "Added a repository", { target: repo, actor: "cli" });
    result.added++;
    enqueueSetup(repo, "init", {}, recentPulls);
    result.queued++;
  }
  return result;
}
