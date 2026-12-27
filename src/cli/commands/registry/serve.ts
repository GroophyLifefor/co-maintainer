/** The `serve` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";
import { SERVE_OUTPUT_FLAGS } from "./flags.ts";

export const SERVE_COMMAND: CommandSpec = {
  name: "serve",
  summary: "Run the dashboard, the webhook and the job worker.",
  usage: ["co-maintainer serve --port=N [options]"],
  groups: [
    {
      title: "Server",
      flags: [
        {
          name: "port",
          value: "N",
          description: "The port to listen on. Required.",
        },
        {
          name: "webhook-url",
          value: "URL",
          description: "The public webhook URL. Defaults to localhost.",
        },
        {
          name: "password",
          value: "TEXT",
          description:
            "Replace the dashboard password on every start, which signs out every session. Leave it out of a service file and change the password in Settings instead.",
        },
        {
          name: "disable-auth",
          value: "password|github",
          description:
            "Force a sign-in method off for this run, whatever Settings says.",
        },
        {
          name: "enable-auth",
          value: "password|github",
          description:
            "Force a sign-in method on for this run, whatever Settings says.",
        },
        {
          name: "trust-proxy",
          description: "Trust x-forwarded-for and x-forwarded-proto.",
        },
        {
          name: "inject-500",
          description: "Return 500 for mutating requests. Debugging only.",
        },
      ],
    },
    SERVE_OUTPUT_FLAGS,
  ],
  examples: ["co-maintainer serve --port=5000"],
};
