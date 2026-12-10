/** Contract test for the Azure OpenAI and Amazon Bedrock presets: the request
 * co-maintainer sends and how it reads what comes back. Answers are replayed
 * from `recorded_compatible.ts`, so nothing leaves the machine and no key is
 * needed. It proves the shape, not that a live account accepts it. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CliError } from "../cli/error.ts";
import { writeUserConfig } from "../config.ts";
import {
  azure,
  bedrock,
  type RecordedAnswer,
} from "../testing/fixtures/recorded_compatible.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { AiRequest } from "../types.ts";
import { openAiCompatibleHost, presetBaseUrl } from "./openai_compatible.ts";
import { OpenRouterProvider } from "./openrouter.ts";

isolateTestFile();

type Sent = { url: string; init: RequestInit; body: Record<string, unknown> };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers each request with the next recorded answer and keeps what was sent. */
function replay(answers: RecordedAnswer[]): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = answers[sent.length];
    assert.ok(answer, "more requests than recorded answers");
    sent.push({
      url: String(input),
      init: init ?? {},
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return sent;
}

const services = [
  {
    name: "azure",
    preset: { resource: "contoso" },
    endpoint: "https://contoso.openai.azure.com/openai/v1/chat/completions",
    model: "my-gpt-4o-deployment",
    recorded: azure,
    unknownModel: azure.unknownDeployment,
  },
  {
    name: "bedrock",
    preset: { region: "us-east-1" },
    endpoint: "https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions",
    model: "openai.gpt-oss-120b-1:0",
    recorded: bedrock,
    unknownModel: bedrock.unknownModel,
  },
];

const ask: AiRequest = {
  system: "You review pull requests.",
  prompt: "Review this.",
  maxTokens: 300,
  job: "contract",
};

const ping = {
  type: "function",
  function: {
    name: "ping",
    description: "Answers pong.",
    parameters: { type: "object", properties: {} },
  },
};

async function providerFor(service: (typeof services)[number]) {
  const base = presetBaseUrl(service.name, service.preset);
  assert.ok(base.ok);
  await writeUserConfig({
    ai: "openai-compatible",
    aiBaseUrl: base.url,
    aiModelQuirks: undefined,
  });
  return new OpenRouterProvider(
    "test-key",
    service.model,
    openAiCompatibleHost(service.model),
  );
}

for (const service of services) {
  test(`${service.name}: the request has the address, key header and body the service expects`, async () => {
    const sent = replay([service.recorded.text]);
    await (await providerFor(service)).complete(ask);
    const [request] = sent;
    assert.equal(sent.length, 1);
    assert.equal(request!.url, service.endpoint);
    assert.equal(request!.init.method, "POST");
    const headers = request!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer test-key");
    assert.equal(headers["Content-Type"], "application/json");
    assert.deepEqual(request!.body, {
      model: service.model,
      messages: [
        { role: "system", content: "You review pull requests." },
        { role: "user", content: "Review this." },
      ],
      max_completion_tokens: 300,
      temperature: 0,
    });
  });

  test(`${service.name}: a recorded text answer is read with its token counts`, async () => {
    replay([service.recorded.text]);
    const answer = await (await providerFor(service)).complete(ask);
    assert.equal(answer.text, "Looks fine.");
    assert.equal(answer.tokensIn, 21);
    assert.equal(answer.tokensOut, 7);
    assert.equal(answer.toolCalls, undefined);
  });

  test(`${service.name}: tools are sent in the function shape and a recorded tool call is read`, async () => {
    const sent = replay([service.recorded.toolCall]);
    const answer = await (
      await providerFor(service)
    ).complete({ ...ask, tools: [ping] });
    assert.deepEqual(sent[0]!.body.tools, [ping]);
    assert.equal(sent[0]!.body.tool_choice, "auto");
    assert.deepEqual(answer.toolCalls, [
      {
        id: "call_8fK2",
        type: "function",
        function: { name: "ping", arguments: "{}" },
      },
    ]);
  });

  test(`${service.name}: a recorded refused key is told apart from an unknown model`, async () => {
    replay([service.recorded.wrongKey]);
    await assert.rejects(
      (await providerFor(service)).complete(ask),
      (error) =>
        error instanceof CliError &&
        error.code === "openai_compatible_unauthorized",
    );
    replay([service.unknownModel]);
    await assert.rejects(
      (await providerFor(service)).complete(ask),
      (error) =>
        error instanceof CliError &&
        error.code === "openai_compatible_unknown_model",
    );
  });
}

test("azure: a recorded refusal of temperature is answered by sending again without it", async () => {
  const sent = replay([azure.temperatureRefused, azure.text]);
  const answer = await (await providerFor(services[0]!)).complete(ask);
  assert.equal(answer.text, "Looks fine.");
  assert.equal(sent.length, 2);
  assert.equal("temperature" in sent[0]!.body, true);
  assert.equal("temperature" in sent[1]!.body, false);
});
