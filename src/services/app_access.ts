import { AppClient, findInstallationForRepo } from "../github/app.ts";
import { readConfig, resolveAppPrivateKey } from "../config.ts";
import { getRepo, setInstallationId } from "../store/repos.ts";
import type { GitHubClient } from "../types.ts";
import { dryRunClient } from "../github/dry_run.ts";
import { peekLicenseState } from "../../ee/license/bind.ts";
import type { PublicKeys } from "../../ee/license/format.ts";
import { getAppDb } from "../store/app_db.ts";
import { insertAudit } from "../store/audit.ts";

/** Keys a test hands in so a license it signed reads as valid. Never set in
 * the product: the real key list stays in `ee/license/keys.ts`. */
let testLicenseKeys: PublicKeys | undefined;
export function useLicenseKeysForTest(keys: PublicKeys | undefined): void {
  testLicenseKeys = keys;
}

/** A staging license sends nothing to GitHub: the client records each write
 * in the audit log and answers as if it had been sent. */
export function wrapForLicense(
  client: GitHubClient,
  isDry: () => boolean = () =>
    peekLicenseState(getAppDb(), Date.now(), testLicenseKeys)?.dryRun === true,
): GitHubClient {
  // A license check that throws is not an answer: the error propagates so a
  // staging license can never fall back to a client that writes to GitHub.
  if (!isDry()) return client;
  return dryRunClient(client, (blocked) => {
    try {
      insertAudit({
        actor: "system",
        kind: "license",
        target: "dry-run",
        summary: `staging license: ${blocked.method} ${blocked.endpoint} not sent to GitHub`,
      });
    } catch {
      // The block still holds when the log cannot be written.
    }
  });
}

/** A GitHub client that acts as the App on one installation. Review jobs and
 * the init, sync and remake jobs `serve` runs both read and write through it,
 * so a server with the App needs no `gh` login and no PAT. */
export function clientFor(installationId: number): GitHubClient {
  const config = readConfig();
  const privateKeyPem = resolveAppPrivateKey(config);
  if (!config.githubAppId || !privateKeyPem) {
    throw new Error("this job needs the GitHub App configured");
  }
  return wrapForLicense(
    new AppClient(config.githubAppId, privateKeyPem, installationId),
  );
}

export async function resolveInstallationId(
  fullName: string,
): Promise<number | undefined> {
  const current = getRepo(fullName)?.installation_id;
  if (current) return current;
  const config = readConfig();
  const privateKeyPem = resolveAppPrivateKey(config);
  if (!config.githubAppId || !privateKeyPem) return undefined;
  const installationId = await findInstallationForRepo(
    config.githubAppId,
    privateKeyPem,
    fullName,
  );
  if (installationId !== undefined) setInstallationId(fullName, installationId);
  return installationId;
}
