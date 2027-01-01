/** A repository's MCP servers as review tools (issue 79).
 *
 * The servers start once per review, before the first model call, and stop
 * however the review ends. Each listed tool the server has and does not mark
 * as writing is offered as `mcp-<server>-<tool>`. A server that does not
 * start, or stops answering, gives `mcp_unavailable` and the review goes on
 * without it.
 *
 * Every result is private. The session keeps each one, so the review can
 * remove a copied passage from what it prints, posts and stores. A result is
 * never logged. */
import type { ToolHandler } from "../ai/mermaid_loop.ts";
import type { CoverageWarning } from "../review/coverage.ts";
import type { Json } from "../types.ts";
import { log } from "../util/log.ts";
import { McpClient, McpError, type McpTool, type Spawn } from "./mcp_client.ts";
import {
  DEFAULT_MCP_TIMEOUT_SECONDS,
  type McpServerConfig,
} from "./mcp_config.ts";

/** One review's MCP servers and the tools they give. */
export type McpSession = {
  tools: ToolHandler[];
  /** The servers that started, in config order, for the Metadata line. */
  servers: string[];
  warnings(): CoverageWarning[];
  /** Every result the model received from an MCP tool in this review. */
  privateResults(): string[];
  /** Stops every server. Never throws, and a second call does nothing. */
  stop(): Promise<void>;
};

export function emptyMcpSession(): McpSession {
  return {
    tools: [],
    servers: [],
    warnings: () => [],
    privateResults: () => [],
    stop: async () => {},
  };
}

/** Two sessions of private tools as one: the repository's MCP servers and a
 * remote client's declared tools. The Metadata line names the first one's
 * servers only. */
export function joinMcpSessions(
  first: McpSession,
  second: McpSession,
): McpSession {
  return {
    tools: [...first.tools, ...second.tools],
    servers: first.servers,
    warnings: () => [...first.warnings(), ...second.warnings()],
    privateResults: () => [
      ...first.privateResults(),
      ...second.privateResults(),
    ],
    stop: () => Promise.all([first.stop(), second.stop()]).then(() => {}),
  };
}

/** Tool names every provider accepts. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The longest server-written tool description the model is shown. */
const MAX_DESCRIPTION_CHARS = 1000;

/** The largest input schema of one MCP tool, in UTF-8 bytes of its JSON. A
 * larger one is refused, since the server writes it and every request of the
 * review would carry it. */
export const MAX_MCP_SCHEMA_BYTES = 16 * 1024;

/** The largest total of all MCP tool definitions in one review, in UTF-8
 * bytes of their JSON. A tool that would pass it is not offered. */
export const MAX_MCP_TOOLS_BYTES = 64 * 1024;

const jsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

export function mcpToolName(server: string, tool: string): string {
  return `mcp-${server}-${tool}`;
}

export function isMcpTool(name: string): boolean {
  return name.startsWith("mcp-");
}

/** The tool's input schema in the provider's function format, or
 * `undefined` when it cannot be sent. MCP requires an object schema. */
export function convertInputSchema(schema: unknown): Json | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return undefined;
  }
  const { $schema: _ignored, ...rest } = schema as Record<string, unknown>;
  if (rest.type !== "object") return undefined;
  if (
    rest.properties !== undefined &&
    (typeof rest.properties !== "object" ||
      rest.properties === null ||
      Array.isArray(rest.properties))
  ) {
    return undefined;
  }
  try {
    // A schema that cannot round-trip through JSON cannot be sent.
    return JSON.parse(JSON.stringify(rest)) as Json;
  } catch {
    return undefined;
  }
}

export type McpSessionDeps = {
  spawn?: Spawn;
  startupMs?: number;
};

type Started = {
  name: string;
  config: McpServerConfig;
  client: McpClient;
  tools: McpTool[];
};

/** What one session collects while its servers start and its tools run. */
type SessionState = {
  warnings: CoverageWarning[];
  results: string[];
  down: Set<string>;
};

/** Warns `mcp_unavailable` once per server. */
function markUnavailable(
  state: SessionState,
  server: string,
  why: string,
): void {
  if (state.down.has(server)) return;
  state.down.add(server);
  state.warnings.push({
    code: "mcp_unavailable",
    message: `The Review tools MCP server ${server} ${why}, so the review went on without it.`,
  });
}

/** Starts every server at once. One that does not start warns and is left
 * out. The rest keep config order. */
async function startServers(
  servers: Record<string, McpServerConfig>,
  deps: McpSessionDeps,
  state: SessionState,
): Promise<Started[]> {
  const settled = await Promise.all(
    Object.entries(servers).map(
      async ([name, config]): Promise<Started | undefined> => {
        try {
          const { client, tools } = await McpClient.start(config, {
            timeoutMs: deps.startupMs,
            spawn: deps.spawn,
          });
          log("mcp", `${name} started · ${tools.length} tool(s) listed`);
          return { name, config, client, tools };
        } catch (error) {
          const reason =
            error instanceof McpError ? error.message : String(error);
          log("mcp", `${name} did not start · ${reason}`);
          markUnavailable(state, name, `did not start (${reason})`);
          return undefined;
        }
      },
    ),
  );
  return settled.filter((item): item is Started => !!item);
}

/** The provider's definition of one MCP tool. */
function toolDefinition(
  server: string,
  wanted: string,
  tool: McpTool,
  parameters: Json,
) {
  const own =
    typeof tool.description === "string" ? tool.description.trim() : "";
  return {
    type: "function",
    function: {
      name: mcpToolName(server, wanted),
      description:
        `Read-only tool ${wanted} of the repository's MCP server ${server}. Its results are private.${
          own ? ` ${own}` : ""
        }`.slice(0, MAX_DESCRIPTION_CHARS),
      parameters,
    },
  };
}

type Offer = {
  definition: ReturnType<typeof toolDefinition>;
  bytes: number;
};

/** Decides whether one wanted tool is offered. A tool that is not gives its
 * warning instead. `usedBytes` is the size of the definitions offered so far
 * in this review. */
function offerTool(
  server: string,
  wanted: string,
  listed: McpTool[],
  usedBytes: number,
): Offer | { warning: CoverageWarning } {
  const refused = (message: string, code = "mcp_tool_refused") => ({
    warning: { code, message } as CoverageWarning,
  });
  const tool = listed.find((item) => item.name === wanted);
  if (!tool) {
    return refused(
      `The Review tools MCP server ${server} has no tool named ${wanted}, so it was not offered.`,
      "mcp_tool_missing",
    );
  }
  if (tool.annotations?.readOnlyHint === false) {
    return refused(
      `The Review tools MCP server ${server} marks ${wanted} as not read-only, so it was not offered.`,
    );
  }
  const name = mcpToolName(server, wanted);
  const parameters = convertInputSchema(tool.inputSchema);
  if (!TOOL_NAME.test(name) || !parameters) {
    return refused(
      `The tool ${wanted} of the Review tools MCP server ${server} cannot be sent to the model as ${name}, so it was not offered.`,
    );
  }
  if (jsonBytes(parameters) > MAX_MCP_SCHEMA_BYTES) {
    return refused(
      `The tool ${wanted} of the Review tools MCP server ${server} has an input schema over ${MAX_MCP_SCHEMA_BYTES / 1024} KB, so it was not offered.`,
    );
  }
  const definition = toolDefinition(server, wanted, tool, parameters);
  const bytes = jsonBytes(definition);
  if (usedBytes + bytes > MAX_MCP_TOOLS_BYTES) {
    return refused(
      `The tool ${wanted} of the Review tools MCP server ${server} would take the tool definitions from Review tools MCP in this review over ${MAX_MCP_TOOLS_BYTES / 1024} KB, so it was not offered.`,
    );
  }
  return { definition, bytes };
}

/** The handler that calls one tool on its server. */
function runHandler(
  { name: server, config, client }: Started,
  wanted: string,
  state: SessionState,
): ToolHandler["run"] {
  const timeoutMs =
    (config.timeoutSeconds ?? DEFAULT_MCP_TIMEOUT_SECONDS) * 1000;
  return async (args) => {
    if (!client.alive || state.down.has(server)) {
      return `The Review tools MCP server ${server} is not available. Answer without it.`;
    }
    try {
      const result = await client.call(wanted, args, timeoutMs);
      state.results.push(result.text);
      return result.isError
        ? `The tool answered with an error:\n${result.text}`
        : result.text;
    } catch (error) {
      if (error instanceof McpError) {
        log("mcp", `${server} stopped answering · ${error.message}`);
        markUnavailable(state, server, `stopped answering (${error.message})`);
        void client.stop();
        return `The Review tools MCP server ${server} stopped answering. Answer without it.`;
      }
      // A JSON-RPC error: the server is still up.
      return `The Review tools MCP server ${server} could not run ${wanted}: ${
        error instanceof Error ? error.message : String(error)
      }.`;
    }
  };
}

/** The offered tools of every started server, in server and config order. */
function buildTools(started: Started[], state: SessionState): ToolHandler[] {
  const tools: ToolHandler[] = [];
  let definitionBytes = 0;
  for (const item of started) {
    for (const wanted of item.config.tools) {
      const offer = offerTool(item.name, wanted, item.tools, definitionBytes);
      if ("warning" in offer) {
        state.warnings.push(offer.warning);
        continue;
      }
      definitionBytes += offer.bytes;
      tools.push({
        name: offer.definition.function.name,
        external: true,
        tool: offer.definition,
        run: runHandler(item, wanted, state),
      });
    }
  }
  return tools;
}

/** Starts every server at once and builds the tools. */
export async function startMcpSession(
  servers: Record<string, McpServerConfig>,
  deps: McpSessionDeps = {},
): Promise<McpSession> {
  const state: SessionState = { warnings: [], results: [], down: new Set() };
  const started = await startServers(servers, deps, state);
  const tools = buildTools(started, state);

  let stopped: Promise<void> | undefined;
  return {
    tools,
    servers: started.map((item) => item.name),
    warnings: () => [...state.warnings],
    privateResults: () => [...state.results],
    stop: () =>
      (stopped ??= Promise.all(started.map((item) => item.client.stop())).then(
        () => {},
      )),
  };
}
