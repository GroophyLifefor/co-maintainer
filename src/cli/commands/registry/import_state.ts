/** The `import-state` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";
import { GITHUB_FLAGS } from "./flags.ts";

export const IMPORT_STATE_COMMAND: CommandSpec = {
  name: "import-state",
  summary:
    "Copy what serverless CI learned, the co-maintainer-state branch, into this server.",
  usage: ["co-maintainer import-state <owner/repo> [options]"],
  groups: [GITHUB_FLAGS],
  examples: ["co-maintainer import-state owner/repo"],
};
