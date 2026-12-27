/** The `oauth` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const OAUTH_COMMAND: CommandSpec = {
  name: "oauth",
  summary: "Sign in to an OAuth AI provider (experimental).",
  usage: [
    "co-maintainer oauth login --provider=sign-in-with-chatgpt",
    "co-maintainer oauth logout --provider=sign-in-with-chatgpt",
    "co-maintainer oauth refresh --provider=sign-in-with-chatgpt",
    "co-maintainer oauth ping --provider=sign-in-with-chatgpt",
    "co-maintainer oauth list-models --provider=sign-in-with-chatgpt",
  ],
  groups: [
    {
      title: "OAuth",
      flags: [
        {
          name: "provider",
          value: "sign-in-with-chatgpt",
          description:
            "Which provider to sign in to. `siwc` is accepted as a short alias.",
        },
      ],
    },
  ],
  examples: [
    "co-maintainer oauth login --provider=sign-in-with-chatgpt",
    "co-maintainer oauth list-models --provider=siwc",
  ],
};
