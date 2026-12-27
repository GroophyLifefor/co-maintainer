/** The `version` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const VERSION_COMMAND: CommandSpec = {
  name: "version",
  summary: "Print the version.",
  usage: ["co-maintainer version"],
  groups: [],
  examples: ["co-maintainer version"],
};
