/** The `clear` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const CLEAR_COMMAND: CommandSpec = {
  name: "clear",
  summary:
    "Delete the generated guides and saved settings for a repository, or for every repository.",
  usage: ["co-maintainer clear <owner/repo|all> [options]"],
  groups: [
    {
      title: "Clear",
      flags: [
        {
          name: "include-cache",
          description:
            "Also delete the fetched evidence: pull request listings, AI job cache, costs, local review carry-over, clones and worktrees. The next init is then a cold build.",
        },
        {
          name: "yes",
          description:
            "Skip the confirmation `all` asks. Needed when there is no terminal.",
        },
      ],
    },
  ],
  examples: [
    "co-maintainer clear owner/repo",
    "co-maintainer clear owner/repo --include-cache",
    "co-maintainer clear all --include-cache --yes",
  ],
};
