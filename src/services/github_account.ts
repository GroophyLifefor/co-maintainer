/** The GitHub account a signed in user links (the enterprise `rbac` module):
 * what the Account page, the sign-in and the refresh timer share. Without the
 * module nothing here is stored or asked. */
import {
  currentLink,
  type GithubAccount,
  type GithubLink,
  type Refresh,
  refreshDueLinks,
  removeLink,
  saveLink,
  type UserTokens,
} from "../../ee/rbac/github_link.ts";
import {
  hasUsers,
  RBAC_MODULE,
  signedInUser,
  userIdOf,
} from "../../ee/rbac/users.ts";
import { requireModule } from "../../ee/license/gate.ts";
import { peekLicenseState } from "../../ee/license/bind.ts";
import type { PublicKeys } from "../../ee/license/format.ts";
import {
  type GithubClientCredentials,
  refreshUserTokens,
} from "../github/oauth.ts";
import { readConfig } from "../config.ts";
import { getAppDb } from "../store/app_db.ts";
import { tokenKey } from "../store/secret_key.ts";
import { log } from "../util/log.ts";
import { USERNAME } from "../server/auth.ts";

/** The GitHub App's client id and secret. Linking needs them whether or not
 * GitHub sign-in is turned on. */
export function githubClient(
  given?: GithubClientCredentials,
): GithubClientCredentials | undefined {
  if (given) return given;
  const config = readConfig();
  return config.githubOAuthClientId && config.githubOAuthClientSecret
    ? {
        clientId: config.githubOAuthClientId,
        clientSecret: config.githubOAuthClientSecret,
      }
    : undefined;
}

function refreshWith(
  client: GithubClientCredentials | undefined,
): Refresh | undefined {
  return client && ((token) => refreshUserTokens(client, token));
}

export function rbacOpen(licenseKeys?: PublicKeys): boolean {
  const state = peekLicenseState(getAppDb(), Date.now(), licenseKeys);
  return requireModule(state, RBAC_MODULE);
}

/** Whether the server has users and teams from the `rbac` module and the
 * license no longer opens it: only admins sign in then. */
export function rolesOff(licenseKeys?: PublicKeys): boolean {
  return !rbacOpen(licenseKeys) && hasUsers();
}

/** What someone who is not an admin reads while roles are off. */
export const ROLES_REFUSAL = "Roles need an Enterprise license. Ask an admin.";

/** Whether the password sign-in is refused: roles are off and its user is no
 * admin, or not on the list. A `login-link` sign-in is the way back. */
export function passwordRefused(licenseKeys?: PublicKeys): boolean {
  return rolesOff(licenseKeys) && !signedInUser("", true)?.isAdmin;
}

/** The id of the user a session belongs to, or `undefined` when the `rbac`
 * module is closed or the session is nobody on its list. */
export function linkingUser(
  username: string,
  licenseKeys?: PublicKeys,
): number | undefined {
  if (!rbacOpen(licenseKeys)) return undefined;
  return userIdOf(username, username === USERNAME);
}

export async function githubLinkOf(
  userId: number,
  client: GithubClientCredentials | undefined,
): Promise<GithubLink> {
  return await currentLink(userId, await tokenKey(), refreshWith(client));
}

export async function linkGithub(
  userId: number,
  account: GithubAccount,
  tokens: UserTokens,
): Promise<"saved" | "taken"> {
  return saveLink(userId, account, tokens, await tokenKey());
}

export function unlinkGithub(userId: number): void {
  removeLink(userId);
}

const REFRESH_EVERY_MS = 5 * 60 * 1000;

/** Keeps every linked account's token alive while `serve` runs, so a link
 * does not lapse because its user has not opened the dashboard. The returned
 * stop resolves once a refresh already under way has finished, so nothing
 * writes to `app.db` after it is closed. */
export function startGithubLinkRefresh(
  licenseKeys?: PublicKeys,
  /** What else to keep current for the linked accounts, after their tokens. */
  after: () => Promise<void> = async () => {},
): () => Promise<void> {
  const run = async () => {
    try {
      const state = peekLicenseState(getAppDb(), Date.now(), licenseKeys);
      const refresh = refreshWith(githubClient());
      if (!requireModule(state, RBAC_MODULE) || !refresh) return;
      await refreshDueLinks(await tokenKey(), refresh);
      await after();
    } catch (error) {
      log(
        "github",
        `could not refresh the linked accounts: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= run().finally(() => (running = undefined));
  };
  tick();
  const timer = setInterval(tick, REFRESH_EVERY_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
