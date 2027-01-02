import {
  completeWithMermaidTools,
  ToolDeadlineError,
  type ToolHandler,
} from "./mermaid_loop.ts";
import type { AiProvider, AiRequest, AiResponse } from "../types.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

function toolCall(name: string, tools: string[]) {
  return [
    {
      id: `call-${name}`,
      type: "function" as const,
      function: { name, arguments: JSON.stringify({ tools }) },
    },
  ];
}

class ScriptedProvider implements AiProvider {
  requests: AiRequest[] = [];
  private readonly script: Partial<AiResponse>[];
  readonly supportsTools: boolean;

  constructor(script: Partial<AiResponse>[], supportsTools = true) {
    this.script = script;
    this.supportsTools = supportsTools;
  }

  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(structuredClone(request));
    const step =
      this.script[this.requests.length - 1] ??
      this.script[this.script.length - 1];
    return Promise.resolve({
      text: "",
      tokensIn: 1,
      tokensOut: 2,
      provider: "openrouter",
      model: "test",
      ...step,
    });
  }
}

const ask = (provider: AiProvider, maxTools = 1, maxToolRounds?: number) =>
  completeWithMermaidTools(
    provider,
    {
      job: "test",
      prompt: "Explain the tree",
      maxTokens: 100,
    },
    maxTools,
    [],
    maxToolRounds,
  );

test("Mermaid tool loop returns final text after reading requested docs", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-mermaid-syntaxes", ["treeView-beta"]) },
    {
      text: "## Findings\n\nNo actionable findings.",
      tokensIn: 2,
      tokensOut: 3,
    },
  ]);
  const result = await ask(provider);
  if (!result.text.includes("No actionable findings")) {
    throw new Error(result.text);
  }
  if (result.tokensIn !== 3 || result.tokensOut !== 5) {
    throw new Error(`tokens were not summed ${JSON.stringify(result)}`);
  }
  if (result.cost !== undefined) {
    throw new Error("unreported cost must stay unknown, not zero");
  }
  const messages = provider.requests[1].messages ?? [];
  const tool = messages.find((message) => message.role === "tool");
  if (
    !tool?.content?.includes("treeView-beta") ||
    !tool.content.includes("rowIndent")
  ) {
    throw new Error(`missing tool result ${JSON.stringify(messages)}`);
  }
});

test("a model that never stops calling tools still gets a final answer", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-mermaid-syntaxes", ["flowchart"]) },
    { toolCalls: toolCall("read-mermaid-syntaxes", ["erDiagram"]) },
    { toolCalls: toolCall("read-mermaid-syntaxes", ["classDiagram"]) },
    { text: "final answer" },
  ]);
  const result = await ask(provider);
  if (result.text !== "final answer") throw new Error(result.text);
  const last = provider.requests[provider.requests.length - 1];
  if (last.tools) throw new Error("the closing call must drop the tools");
  const notice = last.messages?.find(
    (message) =>
      message.role === "user" &&
      message.content?.includes("No more tool calls"),
  );
  if (!notice) {
    throw new Error("the closing call must tell the model tools ran out");
  }
});

test("a caller-supplied round budget is honored instead of the default", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-mermaid-syntaxes", ["flowchart"]) },
    { toolCalls: toolCall("read-mermaid-syntaxes", ["erDiagram"]) },
    { text: "final answer" },
  ]);
  const result = await ask(provider, 1, 2);
  if (result.text !== "final answer") throw new Error(result.text);
  // 2 tool rounds + 1 closing call, not the default 3 + 1.
  if (provider.requests.length !== 3) {
    throw new Error(`expected 3 requests, got ${provider.requests.length}`);
  }
});

test("an unknown tool name becomes a tool error instead of killing the job", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-the-whole-repo", ["flowchart"]) },
    { text: "recovered" },
  ]);
  const result = await ask(provider);
  if (result.text !== "recovered") throw new Error(result.text);
  const tool = (provider.requests[1].messages ?? []).find(
    (message) => message.role === "tool",
  );
  if (!tool?.content?.includes("Tool error: unsupported tool")) {
    throw new Error(`expected a tool error ${tool?.content}`);
  }
});

test("a caller supplied message list is not mutated", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-mermaid-syntaxes", ["flowchart"]) },
    { text: "done" },
  ]);
  await completeWithMermaidTools(
    provider,
    {
      job: "test",
      prompt: "hello",
      messages,
      maxTokens: 100,
    },
    1,
  );
  if (messages.length !== 1) {
    throw new Error(`caller messages were mutated ${JSON.stringify(messages)}`);
  }
});

test("cost is summed across tool rounds when the provider reports it", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-mermaid-syntaxes", ["flowchart"]), cost: 0.25 },
    { text: "done", cost: 0.5 },
  ]);
  const result = await ask(provider);
  if (result.cost !== 0.75) throw new Error(`cost was ${result.cost}`);
});

test("an unreported cost in any round leaves the total unknown", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: toolCall("read-mermaid-syntaxes", ["flowchart"]) },
    { text: "done", cost: 0.5 },
  ]);
  const result = await ask(provider);
  if (result.cost !== undefined) {
    throw new Error(`a partial total was reported as known: ${result.cost}`);
  }
});

test("a provider without tool support skips the loop entirely", async () => {
  const provider = new ScriptedProvider([{ text: "plain" }], false);
  const result = await completeWithMermaidTools(
    provider,
    {
      job: "test",
      prompt: "hi",
      maxTokens: 10,
    },
    1,
  );
  if (result.text !== "plain") throw new Error(result.text);
  if (provider.requests[0].tools) throw new Error("tools were sent anyway");
});

test("a Stop between tool rounds carries the cost of the calls already made", async () => {
  const stop = new AbortController();
  let calls = 0;
  const provider: AiProvider = {
    complete: async (): Promise<AiResponse> => {
      calls++;
      // Stop is pressed while the first call runs. It asks for a tool, so
      // without the Stop a second call would follow.
      stop.abort();
      return {
        text: "",
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "read-mermaid-syntaxes", arguments: "{}" },
          },
        ],
        tokensIn: 100,
        tokensOut: 7,
        cost: 0.01,
        model: "m",
        provider: "openrouter",
      };
    },
  };
  let thrown: unknown;
  try {
    await completeWithMermaidTools(
      provider,
      { job: "review_local", prompt: "review", maxTokens: 100 },
      1,
      [],
      5,
      { signal: stop.signal },
    );
  } catch (error) {
    thrown = error;
  }
  const partial = (thrown as { partial?: AiResponse } | undefined)?.partial;
  if (calls !== 1) throw new Error(`${calls} calls, expected 1`);
  if (partial?.tokensIn !== 100 || partial.tokensOut !== 7) {
    throw new Error(`partial usage: ${JSON.stringify(partial)}`);
  }
});

const lookup = (run: ToolHandler["run"]): ToolHandler => ({
  name: "lookup",
  tool: { type: "function", function: { name: "lookup" } },
  run,
});

const paid = {
  toolCalls: toolCall("lookup", []),
  tokensIn: 10,
  tokensOut: 4,
  cost: 0.25,
};

/** Runs the loop on a script where an `Error` step is a failed call, and
 * returns what it threw. */
async function failing(
  script: (Partial<AiResponse> | Error)[],
  tool: ToolHandler = lookup(() => "found"),
  onResponse?: () => void,
  rounds = 1,
): Promise<Error & { partial?: AiResponse }> {
  const answers = new ScriptedProvider(script as Partial<AiResponse>[]);
  const provider: AiProvider = {
    complete: async (request) => {
      const step = script[answers.requests.length];
      const response = await answers.complete(request);
      if (step instanceof Error) throw step;
      return response;
    },
  };
  try {
    await completeWithMermaidTools(
      provider,
      { job: "test", prompt: "hi", maxTokens: 10 },
      1,
      [tool],
      rounds,
      { onResponse },
    );
  } catch (error) {
    return error as Error & { partial?: AiResponse };
  }
  throw new Error("the loop did not fail");
}

const usage = (partial: AiResponse | undefined) => [
  partial?.tokensIn,
  partial?.tokensOut,
  partial?.cost,
  partial?.costCalls,
];

const paidUsage = [10, 4, 0.25, { known: 1, unknown: 0 }];

test("a failed first call carries no partial cost", async () => {
  const error = await failing([new Error("down")]);
  assert.equal(error.message, "down");
  assert.equal(error.partial, undefined);
});

test("a failed closing call carries the cost of the paid rounds", async () => {
  const error = await failing([paid, new Error("down")]);
  assert.equal(error.message, "down");
  assert.deepEqual(usage(error.partial), paidUsage);
});

test("a failed later round carries the cost of the paid rounds", async () => {
  const error = await failing(
    [paid, new Error("down")],
    undefined,
    undefined,
    3,
  );
  assert.equal(error.message, "down");
  assert.deepEqual(usage(error.partial), paidUsage);
});

test("a tool deadline carries the cost of the call that asked for it", async () => {
  const late = lookup(() => {
    throw new ToolDeadlineError("late");
  });
  const error = await failing([paid], late);
  assert.equal(error.name, "ToolDeadlineError");
  assert.deepEqual(usage(error.partial), paidUsage);
});

test("a failing response callback is thrown as it is", async () => {
  const error = await failing([paid], undefined, () => {
    throw new Error("callback");
  });
  assert.equal(error.message, "callback");
  assert.equal(error.partial, undefined);
});

test("every request and the response keep their exact content", async () => {
  const calls = toolCall("lookup", []);
  const provider = new ScriptedProvider([
    { toolCalls: calls, cost: 0.25 },
    { toolCalls: calls, text: "again", cost: 0.25 },
    { text: "done", cost: 0.5 },
  ]);
  const request = { job: "test", system: "sys", prompt: "hi", maxTokens: 10 };
  const extra = lookup(() => "found");
  const seen: string[] = [];
  const result = await completeWithMermaidTools(
    provider,
    { ...request, withoutMermaidTool: true },
    1,
    [extra],
    2,
    { onResponse: (response) => void seen.push(response.text) },
  );

  const sent = { ...request, withoutMermaidTool: true };
  const start = [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ];
  const round = (content: string | null) => [
    { role: "assistant", content, tool_calls: calls },
    {
      role: "tool",
      tool_call_id: "call-lookup",
      name: "lookup",
      content: "found",
    },
  ];
  const notice = {
    role: "user",
    content:
      "No more tool calls are available. Answer now using only what you already found.",
  };
  assert.deepEqual(provider.requests, [
    { ...sent, messages: start, tools: [extra.tool] },
    { ...sent, messages: [...start, ...round(null)], tools: [extra.tool] },
    {
      ...sent,
      messages: [...start, ...round(null), ...round("again"), notice],
    },
  ]);
  assert.deepEqual(seen, ["", "again", "done"]);
  assert.deepEqual(result, {
    text: "done",
    tokensIn: 3,
    tokensOut: 6,
    provider: "openrouter",
    model: "test",
    cost: 1,
    costCalls: { known: 3, unknown: 0 },
  });
});

test("a provider without tool support reports its one response", async () => {
  const provider = new ScriptedProvider([{ text: "plain" }], false);
  const seen: AiResponse[] = [];
  const request = { job: "test", prompt: "hi", maxTokens: 10 };
  const result = await completeWithMermaidTools(provider, request, 1, [], 3, {
    onResponse: (response) => void seen.push(response),
  });
  assert.deepEqual(provider.requests, [request]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], result);
  assert.equal(result.costCalls, undefined);
});
