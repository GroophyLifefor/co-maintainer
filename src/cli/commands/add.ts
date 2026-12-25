import { readConfig, resolveAppPrivateKey } from "../../config.ts";
import { clientFor, optionsFromConfig } from "../../services/setup.ts";
import {
  estimateOrg,
  listOrgRepos,
  selectRepos,
  type OrgEstimate,
  type OrgRepo,
} from "../../services/org_estimate.ts";
import { addOrgRepos, isAdded } from "../../services/org_add.ts";
import { withAppDb } from "../../store/app_db.ts";
import { log, startHeartbeat } from "../../util/log.ts";
import { askConfirm } from "../prompt.ts";
import { die } from "../error.ts";
import { renderOrgEstimate } from "./estimate.ts";
import type { GitHubClient, Options } from "../../types.ts";

/** Test seams. */
export type AddDeps = {
  client?: GitHubClient;
  confirm?: (question: string) => Promise<boolean>;
};

async function inAppDb<T>(fn: () => T | Promise<T>): Promise<T> {
  const done = await withAppDb(fn);
  if (!done.ok) die(`Nothing was added: ${done.reason}.`);
  return done.value;
}

export async function runAdd(
  options: Options,
  deps: AddDeps = {},
): Promise<void> {
  const org = options.org!;
  const config = readConfig();
  const githubApp = Boolean(config.githubAppId && resolveAppPrivateKey(config));
  // The settings the queued inits will run with. Missing ones stop the run
  // here, before anything is added, and the estimate prices these models.
  const init = optionsFromConfig(`${org}/*`, "init", githubApp);
  const client = deps.client ?? clientFor(options);

  const started = performance.now();
  const stopHeartbeat = startHeartbeat("estimating organisation");
  const say = (message: string) => log("add", message);
  let selected: OrgRepo[];
  let estimate: OrgEstimate;
  try {
    const repos = await listOrgRepos(client, org, say);
    selected = selectRepos(repos, options.all === true).selected;
    estimate = await estimateOrg(client, {
      org,
      all: options.all === true,
      repos,
      ai: init.ai,
      lowModel: init.lowModel,
      highModel: init.highModel,
      ghConcurrent: options.ghConcurrent,
      aiConcurrent: options.aiConcurrent,
      logTime: options.logTime,
      log: say,
    });
  } finally {
    stopHeartbeat();
  }

  const added = await inAppDb(
    () =>
      new Set(
        selected.filter((repo) => isAdded(repo.name)).map((repo) => repo.name),
      ),
  );
  const toAdd = selected.length - added.size;
  console.log(
    [
      "",
      options.all ? "Repositories:" : "Active repositories:",
      ...selected.map(
        (repo) =>
          `  ${repo.name}${added.has(repo.name) ? " (already added)" : ""}`,
      ),
      ...(selected.length ? [] : ["  none"]),
      "",
      renderOrgEstimate(estimate, Math.round(performance.now() - started)),
      "",
    ].join("\n"),
  );
  if (added.size && toAdd) {
    console.log(
      `The estimate includes ${added.size} already added, which will be skipped.`,
    );
  }

  if (toAdd && !options.yes) {
    const confirm = deps.confirm ?? askConfirm;
    if (!(await confirm(`Add ${toAdd} and queue their init?`))) {
      console.log("Nothing was added. --yes adds without asking.");
      return;
    }
  }

  const result = await inAppDb(() => addOrgRepos(selected, { githubApp }));
  console.log(
    `Added ${result.added}, skipped ${result.skipped} already added, queued ${result.queued} init(s).`,
  );
  if (result.queued) {
    console.log(
      "co-maintainer serve runs the queued inits, two at a time. If it is not running, they start when you start it.",
    );
  }
  if (result.withoutApp.length) {
    console.log(
      `The GitHub App is not installed on ${result.withoutApp.join(", ")}: no automatic reviews there until it is.`,
    );
  }
}
