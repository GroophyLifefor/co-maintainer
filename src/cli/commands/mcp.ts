import { serveMcp } from "../../mcp/server.ts";
import { configuredServer, serverTools } from "../../mcp/server_reviews.ts";
import { baseUrl } from "../../remote/http.ts";
import { withCliLogsToStderr } from "../../util/log.ts";
import { CliError, EXIT_USAGE } from "../error.ts";
import { unknownOptionMessage } from "./registry.ts";

/** `co-maintainer mcp`: stdout belongs to the protocol. The source is chosen
 * once, at start: the server remote review uses when one is set up, otherwise
 * the reviews on this computer. `--local` keeps it on this computer. */
export async function runMcp(args: string[]): Promise<void> {
  const unknown = args.find((arg) => arg !== "--local");
  if (unknown !== undefined) {
    throw new CliError(
      "unknown_option",
      unknownOptionMessage(unknown, "mcp"),
      "co-maintainer mcp takes only --local.",
      EXIT_USAGE,
    );
  }
  const server = args.includes("--local") ? undefined : configuredServer();
  // A host that is not a URL is a setup error, said before the client starts.
  if (server) baseUrl(server.host);
  await withCliLogsToStderr(() =>
    serveMcp(
      process.stdin,
      process.stdout,
      server ? serverTools(server) : undefined,
    ),
  );
}
