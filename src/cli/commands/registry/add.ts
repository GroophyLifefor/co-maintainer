/** The `add` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";
import { OUTPUT_FLAGS, GITHUB_FLAGS, CONCURRENCY_FLAGS } from "./flags.ts";

export const ADD_COMMAND: CommandSpec = {
  name: "add",
  summary: "Add a whole organisation's repositories and queue their init.",
  usage: ["co-maintainer add --org <org> [options]"],
  groups: [
    {
      title: "Repositories",
      flags: [
        {
          name: "org",
          value: "ORG",
          description: "The GitHub organisation. Required.",
        },
        {
          name: "all",
          description:
            "Add every repository. The default is the active ones, with a pull request opened in the last 30 days.",
        },
        {
          name: "yes",
          description:
            "Add without asking. Without it the cost estimate is shown and nothing is added until you answer y.",
        },
      ],
    },
    GITHUB_FLAGS,
    {
      title: "Output and diagnostics",
      flags: OUTPUT_FLAGS.flags.filter((flag) => flag.name !== "json"),
    },
    CONCURRENCY_FLAGS,
  ],
  examples: [
    "co-maintainer add --org acme",
    "co-maintainer add --org acme --all --yes",
  ],
};
