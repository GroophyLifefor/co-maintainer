import { serveMcp } from "../../mcp/server.ts";
import { withCliLogsToStderr } from "../../util/log.ts";
import { CliError, EXIT_USAGE } from "../error.ts";
import { unknownOptionMessage } from "./registry.ts";

/** `co-maintainer mcp`: stdout belongs to the protocol. */
export async function runMcp(args: string[]): Promise<void> {
  if (args.length > 0) {
    throw new CliError(
      "unknown_option",
      unknownOptionMessage(args[0]!, "mcp"),
      "co-maintainer mcp takes no options.",
      EXIT_USAGE,
    );
  }
  await withCliLogsToStderr(() => serveMcp());
}
