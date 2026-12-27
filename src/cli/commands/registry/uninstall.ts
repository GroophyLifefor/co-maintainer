/** The `uninstall` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const UNINSTALL_COMMAND: CommandSpec = {
  name: "uninstall",
  summary: "Delete every co-maintainer data file on this machine.",
  usage: ["co-maintainer uninstall [--yes]"],
  groups: [
    {
      title: "Uninstall",
      flags: [
        {
          name: "yes",
          description:
            "Skip the confirmation. Needed when there is no terminal.",
        },
      ],
    },
  ],
  examples: ["co-maintainer uninstall", "co-maintainer uninstall --yes"],
};
