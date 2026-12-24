/** The one place the GitHub API address comes from. */
import { existsSync } from "node:fs";
import { peekLicenseState } from "../../ee/license/bind.ts";
import { CliError } from "../cli/error.ts";
import { appDbPath, getAppDb, isAppDbOpen } from "../store/app_db.ts";
import { Database } from "../store/sqlite.ts";
import { getEnv } from "../util/runtime.ts";

export const PUBLIC_API = "https://api.github.com";

/** True while the loaded license opens enterprise modules, the same state the
 * `ee/` features are gated on. It opens `app.db` for the read when this
 * process does not hold it, also next to a running `serve`, and never creates
 * it: an installation without one has no license. */
function hasEnterpriseLicense(): boolean {
  const open = (db: Parameters<typeof peekLicenseState>[0]) =>
    (peekLicenseState(db, Date.now())?.modules.length ?? 0) > 0;
  if (isAppDbOpen()) return open(getAppDb());
  if (!existsSync(appDbPath())) return false;
  const db = new Database(appDbPath());
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return open(db);
  } finally {
    db.close();
  }
}

/** The base URL of the GitHub REST API: `CM_GITHUB_API_URL`, or
 * api.github.com, without a trailing slash. Any other address needs an
 * Enterprise license, so this throws without one. Every GitHub client calls it
 * before its first request. */
export function githubApiUrl(): string {
  const url = (getEnv("CM_GITHUB_API_URL") || PUBLIC_API).replace(/\/+$/, "");
  if (url !== PUBLIC_API && !hasEnterpriseLicense()) {
    throw new CliError(
      "github_api_license",
      "A GitHub address other than api.github.com needs an Enterprise license.",
      "Load a license with co-maintainer set --license=FILE, or unset CM_GITHUB_API_URL.",
    );
  }
  return url;
}
