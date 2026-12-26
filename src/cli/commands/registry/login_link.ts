/** The `login-link` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";

export const LOGIN_LINK_COMMAND: CommandSpec = {
  name: "login-link",
  summary:
    "Print a one-time dashboard sign-in link, valid for 5 minutes. Run it on the server.",
  usage: ["co-maintainer login-link [--origin=URL]"],
  groups: [
    {
      title: "Sign-in link",
      flags: [
        {
          name: "origin",
          value: "URL",
          description:
            "The address you open the dashboard on. Defaults to the origin of CM_WEBHOOK_URL or the saved webhook URL.",
        },
      ],
    },
  ],
  examples: [
    "co-maintainer login-link",
    "co-maintainer login-link --origin=http://localhost:3000",
  ],
};
