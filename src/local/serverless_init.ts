/** `init` in serverless mode: the guides are built on the runner and written
 * to the `co-maintainer-state` branch of the checkout's origin. */
import { runInitOrRemake } from "../services/setup.ts";
import { runCommand } from "../pr/checkout.ts";
import type { Options } from "../types.ts";
import { log } from "../util/log.ts";
import { gitRoot } from "./git_ops.ts";
import {
  initChanges,
  loadStateBranch,
  STATE_BRANCH,
  writeStateBranch,
} from "./serverless.ts";

export async function runServerlessInit(options: Options): Promise<void> {
  const root = await gitRoot(process.cwd());
  // The last guides come first, so a rule keeps its id across runs.
  await loadStateBranch(root, "origin", options.repo);
  await runInitOrRemake(options);
  await writeStateBranch(
    root,
    "origin",
    await initChanges(options.repo),
    `Guides of ${options.repo}`,
    runCommand,
  );
  log("serverless", `wrote the guides to the ${STATE_BRANCH} branch`);
}
