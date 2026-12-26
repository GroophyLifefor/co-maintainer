/** The co-maintainer MCP server over stdio.
 *
 * Newline-delimited JSON-RPC 2.0, written by hand like the client in
 * `tools/mcp_client.ts`: a server with a few read only tools needs
 * `initialize`, `ping`, `tools/list` and `tools/call`, and the project keeps
 * no runtime dependency for them. Only protocol messages go to stdout. */
import { createInterface } from "node:readline";
import { MCP_PROTOCOL_VERSION } from "../tools/mcp_client.ts";
import { VERSION } from "../version.ts";
import { TOOLS, ToolError } from "./local_reviews.ts";
import type { Tool } from "./local_reviews.ts";

type Id = string | number | null;

type Reply = { result: unknown } | { error: { code: number; message: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(code: number, message: string): Reply {
  return { error: { code, message } };
}

async function callTool(
  tools: Tool[],
  params: Record<string, unknown>,
): Promise<Reply> {
  const tool = tools.find((item) => item.name === params.name);
  if (!tool) return rpcError(-32602, `Unknown tool: ${String(params.name)}`);
  const args = isRecord(params.arguments) ? params.arguments : {};
  const answer = (text: string, isError: boolean): Reply => ({
    result: { content: [{ type: "text", text }], isError },
  });
  try {
    return answer(JSON.stringify(await tool.run(args), null, 2), false);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return answer(
      error instanceof ToolError ? message : `Could not read: ${message}`,
      true,
    );
  }
}

async function handle(
  tools: Tool[],
  method: string,
  params: Record<string, unknown>,
): Promise<Reply> {
  if (method === "initialize") {
    return {
      result: {
        // The messages are the same in every version, so the client's own is
        // accepted.
        protocolVersion:
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "co-maintainer", version: VERSION },
      },
    };
  }
  if (method === "ping") return { result: {} };
  if (method === "tools/list") {
    return {
      result: {
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
          annotations: { readOnlyHint: true },
        })),
      },
    };
  }
  if (method === "tools/call") return callTool(tools, params);
  return rpcError(-32601, "Method not found");
}

/** The answer to one line, or nothing for a notification or a response.
 * `tools` are the local ones unless the caller reads from a server. */
export async function answerLine(
  line: string,
  tools: Tool[] = TOOLS,
): Promise<string | undefined> {
  const reply = (id: Id, body: Reply) =>
    JSON.stringify({ jsonrpc: "2.0", id, ...body });
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return reply(null, rpcError(-32700, "Parse error"));
  }
  if (!isRecord(message)) {
    return reply(null, rpcError(-32600, "Invalid request"));
  }
  const { id, method, params } = message;
  if (typeof method !== "string") return undefined;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  return reply(id, await handle(tools, method, isRecord(params) ? params : {}));
}

/** Serves until the client closes stdin. */
export async function serveMcp(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  tools: Tool[] = TOOLS,
): Promise<void> {
  // A client that goes away mid answer must not end in an EPIPE crash.
  output.on("error", () => {});
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const answer = await answerLine(line, tools);
    if (answer !== undefined) output.write(`${answer}\n`);
  }
}
