/** The `rollback` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const ROLLBACK_COMMAND: CommandSpec = {
  name: "rollback",
  summary:
    "Go back to the version before the last upgrade, restoring its data.",
  usage: ["co-maintainer rollback [--yes]"],
  groups: [
    {
      title: "Rollback",
      flags: [
        {
          name: "yes",
          description:
            "Skip the confirmation. Needed when there is no terminal.",
        },
      ],
    },
  ],
  examples: ["co-maintainer rollback", "co-maintainer rollback --yes"],
};
