/** The `mcp` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const MCP_COMMAND: CommandSpec = {
  name: "mcp",
  summary:
    "Give a coding agent the findings and rules of your reviews, read only, from your server or this computer.",
  usage: ["co-maintainer mcp", "co-maintainer mcp --local"],
  groups: [
    {
      title: "Source",
      flags: [
        {
          name: "local",
          description:
            "Read the reviews on this computer, even when a server is set up for remote review.",
        },
      ],
    },
  ],
  examples: [
    "claude mcp add co-maintainer -- co-maintainer mcp",
    "claude mcp add co-maintainer -- co-maintainer mcp --local",
  ],
};
