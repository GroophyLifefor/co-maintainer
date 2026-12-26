/** `co-maintainer import-state <owner/repo>`: run on the server, once, when a
 * team moves from serverless CI to CI with a server. */
import { CliError, EXIT_RUNTIME, EXIT_USAGE } from "../error.ts";
import { unknownOptionMessage } from "./registry.ts";
import { readConfig } from "../../config.ts";
import { resolveInstallationId } from "../../services/app_access.ts";
import { audit } from "../../services/audit.ts";
import { importState, type ImportResult } from "../../services/import_state.ts";
import { clientFor as appClientFor } from "../../services/review.ts";
import { clientFor } from "../../services/setup.ts";
import { withAppDb } from "../../store/app_db.ts";
import type { GitHubClient, Options } from "../../types.ts";
import { canonicalRepoName } from "../../util/repo_name.ts";
import { getEnv } from "../../util/runtime.ts";

/** `--auth` and `--github-pat` win. Without them a server with a GitHub App
 * reads through it, and any other reads as `init` would. */
async function githubClient(
  repo: string,
  auth: string | undefined,
  pat: string | undefined,
): Promise<GitHubClient> {
  if (auth === undefined && pat === undefined) {
    const installation = await resolveInstallationId(repo);
    if (installation !== undefined) return appClientFor(installation);
  }
  const config = readConfig();
  const chosen =
    auth ??
    (pat === undefined
      ? (getEnv("CO_MAINTAINER_AUTH") ??
        config.repos?.[repo]?.auth ??
        config.auth ??
        "gh")
      : "pat");
  const githubPat =
    pat ?? getEnv("GITHUB_TOKEN") ?? getEnv("GH_TOKEN") ?? config.githubPat;
  if (chosen !== "gh" && chosen !== "pat") {
    throw new CliError("usage", "auth must be one of: gh, pat");
  }
  if (chosen === "pat" && !githubPat) {
    throw new CliError(
      "usage",
      "--auth=pat requires a GitHub token. Pass --github-pat=..., set GITHUB_TOKEN/GH_TOKEN, or run: co-maintainer set --github-pat=...",
    );
  }
  return clientFor({ auth: chosen, githubPat, debug: false } as Options);
}

function report(repo: string, result: ImportResult): void {
  const list = (numbers: number[]) => numbers.map((n) => `#${n}`).join(", ");
  console.log(
    result.guides.length > 0
      ? `Guides: ${result.guides.join(", ")}`
      : result.keptNewerGuides
        ? "Guides: kept the server's, they are newer than the branch's. The first review after this still carries the imported findings."
        : `Guides: none in the branch. Run co-maintainer init ${repo} to build them.`,
  );
  console.log(
    result.imported.length > 0
      ? `Findings: imported for ${list(result.imported)}`
      : "Findings: none imported",
  );
  if (result.skipped.length > 0) {
    console.log(`Already on the server, left as is: ${list(result.skipped)}`);
  }
  for (const path of result.unreadable) {
    console.error(`Not imported, not a readable finding state: ${path}`);
  }
}

export async function runImportState(
  args: string[],
  client?: GitHubClient,
): Promise<void> {
  let name: string | undefined;
  let auth: string | undefined;
  let pat: string | undefined;
  for (const arg of args) {
    if (arg.startsWith("--auth=")) auth = arg.slice("--auth=".length);
    else if (arg.startsWith("--github-pat=")) {
      pat = arg.slice("--github-pat=".length);
    } else if (arg.startsWith("-")) {
      throw new CliError("usage", unknownOptionMessage(arg, "import-state"));
    } else if (name === undefined) name = arg;
    else {
      throw new CliError(
        "usage",
        "import-state takes one repository at a time.",
        undefined,
        EXIT_USAGE,
      );
    }
  }
  if (!name || !/^[^/]+\/[^/]+$/.test(name)) {
    throw new CliError("usage", "Repository must look like owner/repo");
  }
  const done = await withAppDb(async () => {
    const repo = canonicalRepoName(name);
    const result = await importState(
      client ?? (await githubClient(repo, auth, pat)),
      repo,
    );
    audit("repo", "Imported the serverless CI state", {
      actor: "cli",
      target: repo,
    });
    report(repo, result);
  });
  if (!done.ok) {
    throw new CliError(
      "serve_version_mismatch",
      `Nothing was imported: ${done.reason}.`,
      "Run import-state with the same co-maintainer version serve runs.",
      EXIT_RUNTIME,
    );
  }
}
