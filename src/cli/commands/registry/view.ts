/** The `view` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const VIEW_COMMAND: CommandSpec = {
  name: "view",
  summary: "Print the guides co-maintainer generated for a repository.",
  usage: [
    "co-maintainer view [owner/repo] [guide]",
    "co-maintainer view [owner/repo] --list",
    "co-maintainer view [owner/repo] --path",
    "co-maintainer view [owner/repo] --sources [--json]",
  ],
  groups: [
    {
      title: "Guides",
      flags: [
        {
          name: "list",
          description: "List the guide files with their size and build date.",
        },
        {
          name: "sources",
          description:
            "List every guide and instruction rule by id, with the pull requests or instruction file lines it came from.",
        },
        {
          name: "json",
          description: "With --sources, print RULES.json as it is.",
        },
        {
          name: "path",
          description: "Print the directory the guides live in.",
        },
        {
          name: "remote",
          description:
            "Read the guides from the configured remote review server instead.",
        },
      ],
    },
  ],
  examples: [
    "co-maintainer view",
    "co-maintainer view owner/repo review-guide",
    "co-maintainer view owner/repo --list",
    "co-maintainer view owner/repo --remote",
    "co-maintainer view owner/repo --sources",
  ],
};
