import type {
  AiMessage,
  AiProvider,
  AiRequest,
  AiResponse,
  AiToolCall,
  Json,
} from "../types.ts";
import { MERMAID_TOOL, readMermaidSyntaxes } from "./mermaid.ts";
import { ToolGate } from "./tool_gate.ts";
import { log } from "../util/log.ts";

const DEFAULT_MAX_TOOL_ROUNDS = 3;
const TOOL_NAME = "read-mermaid-syntaxes";

/** Async because a review's tools shell out or hit disk, unlike the built-in
 * Mermaid doc lookup. */
export type ToolHandler = {
  tool: Json;
  name: string;
  run: (args: unknown) => Promise<string> | string;
  /** The result comes from outside the repository, so the gate puts the
   * fixed data line before it. */
  external?: boolean;
  /** The result is private, like an MCP result: the review removes any
   * passage copied from it. A remote client's declared tools set it. */
  private?: boolean;
};

/** A tool call nobody answered in time. Unlike any other tool failure it is
 * not handed to the model as a result: it fails the whole call. */
export class ToolDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolDeadlineError";
  }
}

async function runTool(
  call: AiToolCall,
  maxTools: number,
  extraTools: ToolHandler[],
): Promise<string> {
  try {
    if (call.function.name === TOOL_NAME) {
      return readMermaidSyntaxes(JSON.parse(call.function.arguments), maxTools);
    }
    const extra = extraTools.find((item) => item.name === call.function.name);
    if (extra) return await extra.run(JSON.parse(call.function.arguments));
    throw new Error(`unsupported tool: ${call.function.name}`);
  } catch (error) {
    if (error instanceof ToolDeadlineError) throw error;
    return `Tool error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** A Stop between tool rounds, or a failed call after paid rounds. `partial`
 * holds the merged usage of the calls made before it, so their cost is not
 * lost. */
export type StoppedLoopError = DOMException & { partial?: AiResponse };

/** A call that failed after earlier rounds were paid. Their merged usage
 * rides on the error, as on a Stop, so a failed review keeps its known cost. */
function withPartial(error: unknown, partial: AiResponse | undefined): unknown {
  if (partial && error !== null && typeof error === "object") {
    const carrier = error as { partial?: AiResponse };
    carrier.partial ??= partial;
  }
  return error;
}

function stoppedWith(partial: AiResponse | undefined): StoppedLoopError {
  const error = new DOMException("Aborted", "AbortError") as StoppedLoopError;
  if (partial) error.partial = partial;
  return error;
}

type LoopOptions = {
  signal?: AbortSignal;
  onResponse?: (response: AiResponse) => void | Promise<void>;
  /** The review's gate. Left out, results are not limited. */
  gate?: ToolGate;
};

/** Adds one response to the loop's totals and returns it with them. */
type Merge = (response: AiResponse) => AiResponse;

/** What every step of one loop call works with. */
type Loop = {
  provider: AiProvider;
  request: AiRequest;
  maxTools: number;
  extraTools: ToolHandler[];
  maxToolRounds: number;
  options: LoopOptions;
  gate: ToolGate;
  messages: AiMessage[];
  tools: Json[];
  merge: Merge;
};

async function completeWithoutTools(
  provider: AiProvider,
  request: AiRequest,
  onResponse: LoopOptions["onResponse"],
): Promise<AiResponse> {
  const response = await provider.complete(request);
  if (onResponse) await onResponse(response);
  return response;
}

/** The first messages, copied so the caller's list is not mutated, and the
 * tools the model is offered. */
function startConversation(
  request: AiRequest,
  extraTools: ToolHandler[],
): { messages: AiMessage[]; tools: Json[] } {
  const messages: AiMessage[] = [
    ...(request.messages ?? [
      ...(request.system
        ? [{ role: "system" as const, content: request.system }]
        : []),
      { role: "user" as const, content: request.prompt },
    ]),
  ];
  const tools = [
    ...(request.withoutMermaidTool ? [] : [MERMAID_TOOL as unknown as Json]),
    ...extraTools.map((item) => item.tool),
  ];
  return { messages, tools };
}

/** Sums tokens and cost over one loop's responses. The cost stays unknown as
 * soon as one response does not report it. */
function usageMerger(): Merge {
  const totals = {
    tokensIn: 0,
    tokensOut: 0,
    cost: undefined as number | undefined,
  };
  const calls = { known: 0, unknown: 0 };
  return (response) => {
    totals.tokensIn += response.tokensIn;
    totals.tokensOut += response.tokensOut;
    if (response.cost === undefined) calls.unknown++;
    else {
      calls.known++;
      totals.cost = (totals.cost ?? 0) + response.cost;
    }
    return {
      ...response,
      ...totals,
      cost: calls.unknown === 0 ? totals.cost : undefined,
      costCalls: { ...calls },
    };
  };
}

/** One call to the model. A failure carries `sofar`, the usage already paid. */
async function askModel(
  loop: Loop,
  request: AiRequest,
  sofar: AiResponse | undefined,
): Promise<AiResponse> {
  const response = await loop.provider
    .complete(request)
    .catch((error: unknown) => {
      throw withPartial(error, sofar);
    });
  if (loop.options.onResponse) await loop.options.onResponse(response);
  return response;
}

function logRound(loop: Loop, round: number, calls: AiToolCall[]): void {
  log(
    "review-tools",
    `round ${round + 1}/${loop.maxToolRounds} · ${calls.length} call(s): ${calls
      .map((call) => call.function.name)
      .join(", ")}`,
  );
}

/** Runs one call, unless the gate refuses it. */
async function runGatedTool(loop: Loop, call: AiToolCall) {
  const refused = loop.gate.refuse(call.function.name);
  const raw = refused ?? (await runTool(call, loop.maxTools, loop.extraTools));
  log(
    "review-tools",
    `${call.function.name}(${call.function.arguments}) → ${raw.length} chars${
      raw.startsWith("Tool error") || raw.startsWith("codegraph ")
        ? `: ${raw.slice(0, 200)}`
        : ""
    }`,
  );
  return { call, raw, refused: refused !== undefined };
}

/** Runs the calls together and writes their results into the messages. */
async function runRequestedTools(
  loop: Loop,
  calls: AiToolCall[],
  sofar: AiResponse,
): Promise<void> {
  const ran = await Promise.all(
    calls.map((call) => runGatedTool(loop, call)),
  ).catch((error: unknown) => {
    throw withPartial(error, sofar);
  });
  // The gate counts in call order, so the budget is spent the same way
  // whichever tool finished first.
  const results = ran.map(({ call, raw, refused }) => ({
    call,
    result: loop.gate.accept(call.function.name, raw, {
      refused,
      external: loop.extraTools.find((item) => item.name === call.function.name)
        ?.external,
    }),
  }));
  for (const { call, result } of results) {
    loop.messages.push({
      role: "tool",
      tool_call_id: call.id,
      name: call.function.name,
      content: result,
    });
  }
}

/** Asks the model once and runs the tools it asks for. `done` is set when it
 * asked for none, so `response` is the answer. */
async function toolRound(
  loop: Loop,
  round: number,
  sofar: AiResponse | undefined,
): Promise<{ done: boolean; response: AiResponse }> {
  if (loop.options.signal?.aborted) {
    // The calls this loop already made are paid. They ride on the error
    // so the caller can still record their cost.
    throw stoppedWith(sofar);
  }
  const { request, messages, tools } = loop;
  const response = await askModel(loop, { ...request, messages, tools }, sofar);
  const merged = loop.merge(response);
  if (!response.toolCalls?.length) return { done: true, response: merged };
  loop.gate.round();
  logRound(loop, round, response.toolCalls);
  messages.push({
    role: "assistant",
    content: response.text || null,
    tool_calls: response.toolCalls,
  });
  await runRequestedTools(loop, response.toolCalls, merged);
  return { done: false, response: merged };
}

/** The round budget is spent: one more call, without tools. */
async function finalAnswer(
  loop: Loop,
  sofar: AiResponse | undefined,
): Promise<AiResponse> {
  log(
    "review-tools",
    `round budget (${loop.maxToolRounds}) exhausted with the model still requesting tools`,
  );
  const { request, messages } = loop;
  messages.push({
    role: "user",
    content:
      "No more tool calls are available. Answer now using only what you already found.",
  });
  return loop.merge(await askModel(loop, { ...request, messages }, sofar));
}

export async function completeWithMermaidTools(
  provider: AiProvider,
  request: AiRequest,
  maxTools: number,
  extraTools: ToolHandler[] = [],
  maxToolRounds: number = DEFAULT_MAX_TOOL_ROUNDS,
  options: LoopOptions = {},
): Promise<AiResponse> {
  const gate = options.gate ?? new ToolGate();
  if (provider.supportsTools === false) {
    return completeWithoutTools(provider, request, options.onResponse);
  }
  const loop: Loop = {
    provider,
    request,
    maxTools,
    extraTools,
    maxToolRounds,
    options,
    gate,
    ...startConversation(request, extraTools),
    merge: usageMerger(),
  };
  let sofar: AiResponse | undefined;
  for (let round = 0; round < maxToolRounds; round++) {
    const step = await toolRound(loop, round, sofar);
    if (step.done) return step.response;
    sofar = step.response;
  }
  return finalAnswer(loop, sofar);
}
