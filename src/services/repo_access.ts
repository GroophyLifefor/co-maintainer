/** What a signed in user may see (the enterprise `rbac` module): the list
 * GitHub gives for their linked account, read with their own token, and the
 * public repositories of this server.
 *
 * The user's list costs one request for the installations and one for every
 * hundred repositories of each, from the user's own budget. It is read at
 * sign-in and at least once an hour. A list older than an hour that cannot be
 * read again shows nothing. */
import {
  readRepoAccess,
  saveRepoAccess,
  usersDueForRepoAccess,
} from "../../ee/rbac/repo_access.ts";
import { accessTokenOf } from "../../ee/rbac/github_link.ts";
import { RBAC_MODULE } from "../../ee/rbac/users.ts";
import { requireModule } from "../../ee/license/gate.ts";
import { peekLicenseState } from "../../ee/license/bind.ts";
import type { PublicKeys } from "../../ee/license/format.ts";
import { githubApiUrl } from "../github/api_url.ts";
import { AppJwtClient } from "../github/app.ts";
import type { GithubClientCredentials } from "../github/oauth.ts";
import { getAppDb } from "../store/app_db.ts";
import { listAllRepoRows } from "../store/repos.ts";
import type { RepoRow } from "../store/rows.ts";
import { tokenKey } from "../store/secret_key.ts";
import { log } from "../util/log.ts";
import { githubClient, githubLinkOf } from "./github_account.ts";

const HOUR_MS = 60 * 60 * 1000;
/** The background refresh reads a list before a page would have to wait. */
const DUE_MS = 50 * 60 * 1000;
const REQUEST_MS = 10_000;
/** After a failed read GitHub is left alone this long: an open page polls, and
 * every poll would ask again. */
const RETRY_MS = 60_000;

export type UserAccess = {
  /** Repository names in lower case, from the user's own list. */
  repos: Set<string>;
  linked: boolean;
  failed: boolean;
  sso: boolean;
};

type ListedRepo = {
  full_name: string;
  private: boolean;
  visibility?: string;
};

async function read(url: string, token?: string): Promise<Response> {
  return await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "co-maintainer",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(REQUEST_MS),
  });
}

/** Every page of a list GitHub wraps in an object, under `field`. `sso` hears
 * of an answer that left organizations out. */
async function readAll<T>(
  path: string,
  field: string,
  token: string,
  sso: () => void,
): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const response = await read(
      `${githubApiUrl()}/${path}?per_page=100&page=${page}`,
      token,
    );
    if (response.headers.has("x-github-sso")) sso();
    if (!response.ok) throw new ReadRefused(response);
    const body = (await response.json()) as Record<string, unknown>;
    const found = (body[field] ?? []) as T[];
    items.push(...found);
    if (found.length < 100) return items;
  }
}

class ReadRefused extends Error {
  readonly response: Response;
  constructor(response: Response) {
    super(`GitHub answered ${response.status}`);
    this.response = response;
  }
}

/** A refusal of one installation that says nothing about the others: the
 * organization wants a SAML SSO sign-in, or the installation is suspended. */
async function refusesOneInstallation(error: unknown): Promise<boolean> {
  if (!(error instanceof ReadRefused) || error.response.status !== 403) {
    return false;
  }
  if (error.response.headers.has("x-github-sso")) return true;
  return /suspended/i.test(await error.response.text());
}

async function fetchUserRepos(
  token: string,
): Promise<{ repos: string[]; sso: boolean }> {
  let sso = false;
  const heard = () => (sso = true);
  const installations = await readAll<{ id: number }>(
    "user/installations",
    "installations",
    token,
    heard,
  );
  const repos: string[] = [];
  for (const installation of installations) {
    try {
      const found = await readAll<ListedRepo>(
        `user/installations/${installation.id}/repositories`,
        "repositories",
        token,
        heard,
      );
      repos.push(...found.map((repo) => repo.full_name));
    } catch (error) {
      if (!(await refusesOneInstallation(error))) throw error;
    }
  }
  return { repos, sso };
}

const reading = new Map<number, Promise<void>>();
/** When a user's list last failed, by the database and the user. */
const failedAt = new WeakMap<object, Map<number, number>>();

function failuresOf(db: object): Map<number, number> {
  let failures = failedAt.get(db);
  if (!failures) failedAt.set(db, (failures = new Map()));
  return failures;
}

/** Reads the user's list again and stores it. A failure keeps the stored one
 * and is only logged: its age decides whether it is still used. Without
 * `client` the token is used as it is, which is what a sign-in wants: it has
 * just been given. */
export async function refreshRepoAccess(
  userId: number,
  client?: GithubClientCredentials,
): Promise<void> {
  const failures = failuresOf(getAppDb());
  let running = reading.get(userId);
  if (!running) {
    const failed = failures.get(userId);
    if (failed !== undefined && Date.now() - failed < RETRY_MS) return;
    running = (async () => {
      const link = await githubLinkOf(userId, client);
      if (link.state !== "linked") return;
      const token = accessTokenOf(userId, await tokenKey());
      if (!token) throw new Error("the stored token cannot be read");
      const { repos, sso } = await fetchUserRepos(token);
      saveRepoAccess(userId, link.githubId, repos, sso);
    })()
      .catch((error) => {
        failures.set(userId, Date.now());
        log(
          "github",
          `could not check a user's repository access: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => reading.delete(userId));
    reading.set(userId, running);
  }
  await running;
}

function ageOf(iso: string): number {
  return Date.now() - Date.parse(iso);
}

/** Whether the next `userAccess` has to wait for GitHub: a read is under way,
 * or the stored list is an hour old and the last read did not just fail. */
export async function repoAccessPending(
  userId: number,
  given?: GithubClientCredentials,
): Promise<boolean> {
  const link = await githubLinkOf(userId, githubClient(given));
  if (link.state !== "linked") return false;
  if (reading.has(userId)) return true;
  const stored = readRepoAccess(userId);
  if (stored && ageOf(stored.checkedAt) < HOUR_MS) return false;
  const failed = failuresOf(getAppDb()).get(userId);
  return failed === undefined || Date.now() - failed >= RETRY_MS;
}

/** The user's list as a request may use it, read again first when it is an
 * hour old, and after a read under way. */
export async function userAccess(
  userId: number,
  given?: GithubClientCredentials,
): Promise<UserAccess> {
  const client = githubClient(given);
  const link = await githubLinkOf(userId, client);
  if (link.state !== "linked") {
    return { repos: new Set(), linked: false, failed: false, sso: false };
  }
  let stored = readRepoAccess(userId);
  if (
    reading.has(userId) ||
    !stored ||
    ageOf(stored.checkedAt) >= HOUR_MS
  ) {
    await refreshRepoAccess(userId, client);
    stored = readRepoAccess(userId);
  }
  const usable = stored && ageOf(stored.checkedAt) <= HOUR_MS;
  return {
    repos: new Set(usable ? stored!.repos : []),
    linked: true,
    failed: !usable,
    sso: usable ? stored!.sso : false,
  };
}

/** Reads the lists that are about to turn an hour old. `serve` runs it with
 * the refresh of the links. */
export async function refreshDueRepoAccess(
  licenseKeys?: PublicKeys,
): Promise<void> {
  const state = peekLicenseState(getAppDb(), Date.now(), licenseKeys);
  if (!requireModule(state, RBAC_MODULE)) return;
  const before = new Date(Date.now() - DUE_MS).toISOString();
  const client = githubClient();
  for (const userId of usersDueForRepoAccess(before)) {
    await refreshRepoAccess(userId, client);
  }
}

type App = { appId: string; privateKeyPem: string };

function isPublic(repo: ListedRepo): boolean {
  return repo.private === false && (repo.visibility ?? "public") === "public";
}

/** The public repositories of this server, each asked at most once an hour:
 * through the App for the repositories of its installations, with no token
 * for the others (a CLI repository). What cannot be asked counts as private. */
export function createPublicRepos() {
  const known = new Map<string, { open: boolean; at: number }>();
  const failed = new Map<string, number>();
  const asking = new Map<string, Promise<void>>();

  /** One question at a time under `key`, and none for a minute after one that
   * failed. */
  function once(key: string, ask: () => Promise<void>): Promise<void> {
    let running = asking.get(key);
    if (running) return running;
    if (Date.now() - (failed.get(key) ?? -RETRY_MS) < RETRY_MS) {
      return Promise.resolve();
    }
    running = ask()
      .catch((error) => {
        failed.set(key, Date.now());
        log(
          "github",
          `could not check whether ${key} is public: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => asking.delete(key));
    asking.set(key, running);
    return running;
  }

  const fresh = (name: string) => {
    const entry = known.get(name);
    return entry !== undefined && Date.now() - entry.at < HOUR_MS;
  };

  async function askInstallations(rows: RepoRow[], app: App): Promise<void> {
    const client = new AppJwtClient(app.appId, app.privateKeyPem);
    const ids = new Set(
      rows.flatMap((row) =>
        row.installation_id === null ? [] : [row.installation_id],
      ),
    );
    for (const id of ids) {
      await once(`installation ${id}`, async () => {
        const found = await readAll<ListedRepo>(
          "installation/repositories",
          "repositories",
          await client.installationToken(id),
          () => {},
        );
        for (const repo of found) {
          known.set(repo.full_name.toLowerCase(), {
            open: isPublic(repo),
            at: Date.now(),
          });
        }
      });
    }
  }

  async function askOne(fullName: string): Promise<void> {
    await once(fullName, async () => {
      const response = await read(`${githubApiUrl()}/repos/${fullName}`);
      // Only an answer about the repository is kept: a rate limit or an
      // outage says nothing, and it stays private until it can be asked.
      if (!response.ok && response.status !== 404) {
        throw new ReadRefused(response);
      }
      known.set(fullName.toLowerCase(), {
        open: response.ok && isPublic((await response.json()) as ListedRepo),
        at: Date.now(),
      });
    });
  }

  /** The public ones among the repositories of this server that `own` does
   * not already name, in lower case. */
  return async function publicRepos(
    own: ReadonlySet<string>,
    app: App | undefined,
  ): Promise<Set<string>> {
    const rows = listAllRepoRows().filter(
      (row) => !own.has(row.full_name.toLowerCase()),
    );
    const stale = () =>
      rows.filter((row) => !fresh(row.full_name.toLowerCase()));
    if (app && stale().length > 0) await askInstallations(stale(), app);
    for (const row of stale()) await askOne(row.full_name);
    return new Set(
      rows
        .map((row) => row.full_name.toLowerCase())
        .filter((name) => fresh(name) && known.get(name)!.open),
    );
  };
}
