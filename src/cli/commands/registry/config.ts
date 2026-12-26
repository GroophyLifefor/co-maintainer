/** The `config` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const CONFIG_COMMAND: CommandSpec = {
  name: "config",
  summary: "Read and edit the user config without opening the file.",
  usage: [
    "co-maintainer config list",
    "co-maintainer config get <key>",
    "co-maintainer config set <key> <value>",
    "co-maintainer config unset <key>",
    "co-maintainer config path [--all]",
  ],
  groups: [
    {
      title: "Subcommands",
      flags: [
        {
          name: "all",
          description:
            "With `path`, also print the repos and cache directories.",
        },
      ],
    },
  ],
  examples: [
    "co-maintainer config list",
    "co-maintainer config get high-model",
    "co-maintainer config set remote-host https://review.example.com",
    "co-maintainer config path --all",
  ],
};
