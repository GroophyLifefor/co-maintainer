/** The `mcp` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const MCP_COMMAND: CommandSpec = {
  name: "mcp",
  summary:
    "Give a coding agent the findings and rules of your local reviews, read only.",
  usage: ["co-maintainer mcp"],
  groups: [],
  examples: ["claude mcp add co-maintainer -- co-maintainer mcp"],
};
