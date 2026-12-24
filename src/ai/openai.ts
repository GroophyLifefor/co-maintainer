/** OpenAI via the Responses API.
 *
 * Chosen over Chat Completions on OpenAI's own advice: "Reasoning models work
 * better with the Responses API" (platform.openai.com/docs/guides/reasoning).
 * Responses has a different shape from the Chat-Completions style the rest of
 * this codebase's `AiRequest`/`AiMessage` types follow (OpenRouter speaks Chat
 * Completions directly), so this file is the one place that translates:
 *
 *  - the system message becomes the top-level `instructions` field
 *  - a tool call is its own `function_call` item, not a field on a message
 *  - a tool's result is a `function_call_output` item, referenced by `call_id`
 *  - a function tool is `{type:"function", name, parameters}`, not nested
 *    under a `function` key
 *  - usage is `input_tokens`/`output_tokens`, not `prompt_tokens`/
 *    `completion_tokens`, and carries no dollar cost at all
 *
 * ponytail: a tool round replays only the function call and its result, not
 * the `reasoning` items a reasoning model's own turn produced alongside them.
 * OpenAI's function-calling guide says those "must also be passed back with
 * tool call outputs" for a reasoning model, so a multi-round tool loop with
 * one (`gpt-6-astra` and similar) may reason less well on later rounds than
 * it could, or in the worst case have a round rejected for missing context.
 * The full fix is `previous_response_id`, which needs a response id to
 * survive between calls, and `AiProvider.complete` is stateless for every
 * provider. Upgrade path: thread a response id through `AiResponse` if this
 * turns out to matter in practice. Codegraph's own tool loop caps rounds low
 * (mermaid_loop.ts's `maxToolRounds`), which limits how much is at stake.
 */
import type {
  AiMessage,
  AiProvider,
  AiRequest,
  AiResponse,
  AiToolCall,
  Json,
} from "../types.ts";
import { getEnv } from "../util/runtime.ts";
import {
  noteReasoningDropped,
  outputLimitError,
  withoutRefusedPart,
} from "./provider.ts";
import { interruptSignal } from "../util/interrupt.ts";
import { aiTimeoutInit } from "./timeout.ts";
import { callModel } from "./retry.ts";
import {
  CliError,
  EXIT_RUNTIME,
  EXIT_USAGE,
  connectionCut,
  networkFailure,
  readBody,
} from "../cli/error.ts";

/** `CM_OPENAI_URL` points at a local fake in tests. Unset means the real
 * endpoint, so production behavior is unchanged. */
export function openAiBase(): string {
  const endpoint =
    getEnv("CM_OPENAI_URL") ?? "https://api.openai.com/v1/responses";
  return endpoint.replace(/\/responses\/?$/, "");
}

/** A failed response as actionable text. Only `error.message` is
 * shown: the raw body can carry request ids that mean nothing in a terminal. */
export function openAiError(
  model: string,
  status: number,
  body: string,
): CliError {
  let detail = "";
  let code = "";
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; code?: string };
    };
    detail = String(parsed.error?.message ?? "");
    code = String(parsed.error?.code ?? "");
  } catch {
    detail = body.trim().slice(0, 200);
  }
  if (status === 401) {
    return new CliError(
      "openai_unauthorized",
      "OpenAI rejected the API key.",
      "Set a new one with co-maintainer set --token=...",
      EXIT_USAGE,
    );
  }
  // Only the code says the model is unknown. Other 400s mention "model" too,
  // a context that is too long or a setting this model does not take.
  if ((status === 400 || status === 404) && code === "model_not_found") {
    return new CliError(
      "openai_unknown_model",
      `OpenAI does not know the model ${model}.`,
      "Pick one at https://platform.openai.com/docs/models and set it with co-maintainer set --high-model=...",
      EXIT_USAGE,
    );
  }
  return new CliError(
    "openai_failed",
    `OpenAI failed with ${status}${detail ? `: ${detail}` : "."}`,
    undefined,
    EXIT_RUNTIME,
  );
}

/** The Chat-Completions-shaped message list every caller already builds
 * (`chatBody` does the same fallback for OpenRouter). */
function effectiveMessages(request: AiRequest): AiMessage[] {
  return (
    request.messages ?? [
      ...(request.system
        ? [{ role: "system" as const, content: request.system }]
        : []),
      { role: "user" as const, content: request.prompt },
    ]
  );
}

type ResponsesTool = {
  type: "function";
  name: string;
  description?: string;
  parameters?: unknown;
};

/** `{type:"function",function:{name,parameters}}` (what `mermaid.ts` and the
 * codegraph tools build) to Responses' flat shape. */
function toResponsesTool(tool: Json): ResponsesTool {
  const fn = (tool.function ?? {}) as Json;
  return {
    type: "function",
    name: String(fn.name ?? ""),
    description: fn.description ? String(fn.description) : undefined,
    parameters: fn.parameters,
  };
}

/** A tool call and its result do not live inside a message the way Chat
 * Completions nests them. Each is its own item in `input`. */
function toResponsesInput(messages: AiMessage[]): {
  instructions: string | undefined;
  input: Json[];
} {
  const input: Json[] = [];
  let instructions: string | undefined;
  for (const message of messages) {
    if (message.role === "system") {
      instructions = instructions
        ? `${instructions}\n\n${message.content ?? ""}`
        : String(message.content ?? "");
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: message.content ?? "",
      });
      continue;
    }
    if (message.tool_calls?.length) {
      if (message.content) {
        input.push({ role: "assistant", content: message.content });
      }
      for (const call of message.tool_calls) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      continue;
    }
    input.push({ role: message.role, content: message.content ?? "" });
  }
  return { instructions, input };
}

export type ResponsesBodyOptions = {
  /** The ChatGPT plan usage route. It rejects `max_output_tokens` and
   * requires `store: false` with `stream: true`, unlike the API-key route
   * this file otherwise targets. */
  planUsage?: boolean;
};

export function responsesBody(
  model: string,
  request: AiRequest,
  options: ResponsesBodyOptions = {},
): Json {
  const { instructions, input } = toResponsesInput(effectiveMessages(request));
  const schema = request.responseFormat?.json_schema as Json | undefined;
  return {
    model,
    ...(instructions ? { instructions } : {}),
    input,
    ...(options.planUsage
      ? { store: false, stream: true }
      : { max_output_tokens: request.maxTokens }),
    ...(request.reasoningEffort
      ? { reasoning: { effort: request.reasoningEffort } }
      : {}),
    ...(request.tools?.length
      ? {
          tools: request.tools.map(toResponsesTool),
          tool_choice: "auto",
        }
      : {}),
    ...(schema
      ? {
          text: {
            format: {
              type: "json_schema",
              name: schema.name,
              schema: schema.schema,
              strict: schema.strict ?? false,
            },
          },
        }
      : {}),
  };
}

type ResponsesOutputItem = {
  type: string;
  content?: { type: string; text?: string; refusal?: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
};

export function parseResponsesBody(
  json: Json,
  model: string,
  provider: AiResponse["provider"] = "openai",
): AiResponse {
  const output = Array.isArray(json.output)
    ? (json.output as ResponsesOutputItem[])
    : [];
  const texts: string[] = [];
  const toolCalls: AiToolCall[] = [];
  for (const item of output) {
    if (item.type === "function_call" && item.call_id && item.name) {
      toolCalls.push({
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments ?? "{}" },
      });
      continue;
    }
    if (item.type !== "message") continue;
    for (const part of item.content ?? []) {
      if (part.type === "refusal") {
        throw new CliError(
          "openai_refusal",
          `OpenAI refused to answer: ${part.refusal ?? "no reason given"}`,
          undefined,
          EXIT_RUNTIME,
        );
      }
      if (part.type === "output_text" && part.text) texts.push(part.text);
    }
  }
  const usage = json.usage as Json | undefined;
  const text = texts.join("");
  if (json.status === "incomplete" && !text.trim() && !toolCalls.length) {
    throw outputLimitError(provider, model);
  }
  return {
    text,
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(json.status === "incomplete" &&
    ((json.incomplete_details as Json | undefined)?.reason ??
      "max_output_tokens") === "max_output_tokens"
      ? { cutOff: true as const }
      : {}),
    tokensIn: Number(usage?.input_tokens ?? 0),
    tokensOut: Number(usage?.output_tokens ?? 0),
    // OpenAI's Responses API reports no dollar cost, so this is always
    // unknown (`costReasonText`'s "provider_did_not_report").
    cost: undefined,
    model,
    provider,
  };
}

/** The SSE body the plan usage route always returns (`stream: true`). The
 * text deltas are ignored. The output items arrive as their own
 * `response.output_item.done` events, because this route's terminal
 * `response.completed` carries an empty `output` array (the standard API
 * fills it). The terminal response supplies `usage` and `status`. The
 * collected items supply `output`, so the shared {@link parseResponsesBody}
 * sees the same shape on both routes. A stream with no terminal response
 * throws, and one cut mid-way names `url`'s host. */
export async function readResponsesStream(
  response: Response,
  url: string,
): Promise<Json> {
  if (!response.body) {
    throw new Error("OpenAI returned no response body to stream");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let terminal: Json | undefined;
  const items: Json[] = [];
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (error) {
      if (error instanceof TypeError) throw connectionCut(url, error);
      throw error;
    }
    const { done, value } = chunk;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE events are separated by a blank line. Tolerate CRLF.
    buffer = buffer.replace(/\r/g, "");
    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let event: Json;
        try {
          event = JSON.parse(data) as Json;
        } catch {
          continue;
        }
        const type = String(event.type ?? "");
        if (type === "response.output_item.done" && event.item) {
          items.push(event.item as Json);
        } else if (
          type === "response.completed" ||
          type === "response.incomplete" ||
          type === "response.failed"
        ) {
          terminal = event.response as Json | undefined;
        }
      }
      index = buffer.indexOf("\n\n");
    }
  }
  if (!terminal) throw new Error("OpenAI stream ended without a response");
  const output = terminal.output;
  if (Array.isArray(output) && output.length > 0) return terminal;
  return { ...terminal, output: items };
}

export class OpenAiProvider implements AiProvider {
  readonly supportsTools = true;
  private readonly endpoint = `${openAiBase()}/responses`;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model: string) {
    if (!apiKey) throw new Error("OpenAI requires an API key");
    this.apiKey = apiKey;
    this.model = model;
  }

  private async post(body: Json): Promise<Response> {
    // Outside the try: a config that cannot be read is not a network failure.
    const timeout = aiTimeoutInit();
    try {
      return await fetch(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: interruptSignal(),
        ...timeout,
      });
    } catch (error) {
      throw networkFailure(this.endpoint, error);
    }
  }

  async complete(request: AiRequest): Promise<AiResponse> {
    let current = request;
    for (;;) {
      const { response, body: text } = await callModel(
        current,
        () => this.post(responsesBody(this.model, current)),
        (answer) => readBody(this.endpoint, answer),
      );
      if (response.ok) {
        return noteReasoningDropped(
          current,
          request,
          parseResponsesBody(JSON.parse(text) as Json, this.model),
        );
      }
      const lighter =
        response.status === 400
          ? withoutRefusedPart(
              current,
              text,
              /text\.format|json_schema|structured/i,
            )
          : undefined;
      if (!lighter) throw openAiError(this.model, response.status, text);
      current = lighter;
    }
  }
}
