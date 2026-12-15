/** Answers an OpenAI-compatible service sends, kept as data so a contract
 * test can replay them without a key or a network. They follow each
 * service's documented response shape, including the extra fields Azure adds.
 * They were not captured from a live account. */
export type RecordedAnswer = { status: number; body: unknown };

const usage = { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 };

const pingCall = {
  id: "call_8fK2",
  type: "function",
  function: { name: "ping", arguments: "{}" },
};

export const azure = {
  text: {
    status: 200,
    body: {
      id: "chatcmpl-azure-1",
      object: "chat.completion",
      created: 1765000000,
      model: "gpt-4o-2024-11-20",
      system_fingerprint: "fp_azure",
      prompt_filter_results: [
        {
          prompt_index: 0,
          content_filter_results: { hate: { filtered: false } },
        },
      ],
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "Looks fine." },
          content_filter_results: {
            hate: { filtered: false, severity: "safe" },
          },
        },
      ],
      usage,
    },
  },
  toolCall: {
    status: 200,
    body: {
      id: "chatcmpl-azure-2",
      object: "chat.completion",
      model: "gpt-4o-2024-11-20",
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: { role: "assistant", content: null, tool_calls: [pingCall] },
        },
      ],
      usage,
    },
  },
  wrongKey: {
    status: 401,
    body: {
      error: {
        code: "401",
        message:
          "Access denied due to invalid subscription key or wrong API endpoint.",
      },
    },
  },
  unknownDeployment: {
    status: 404,
    body: {
      error: {
        code: "DeploymentNotFound",
        message:
          "The API deployment for this resource does not exist. If you created the deployment within the last 5 minutes, please wait a moment and try again.",
      },
    },
  },
  temperatureRefused: {
    status: 400,
    body: {
      error: {
        code: "unsupported_value",
        param: "temperature",
        message:
          "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
      },
    },
  },
} satisfies Record<string, RecordedAnswer>;

export const bedrock = {
  text: {
    status: 200,
    body: {
      id: "chatcmpl-bedrock-1",
      object: "chat.completion",
      created: 1765000000,
      model: "openai.gpt-oss-120b-1:0",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "Looks fine." },
        },
      ],
      usage,
    },
  },
  toolCall: {
    status: 200,
    body: {
      id: "chatcmpl-bedrock-2",
      object: "chat.completion",
      model: "openai.gpt-oss-120b-1:0",
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: { role: "assistant", content: "", tool_calls: [pingCall] },
        },
      ],
      usage,
    },
  },
  wrongKey: {
    status: 403,
    body: {
      error: {
        code: "invalid_api_key",
        message: "The security token included in the request is invalid.",
      },
    },
  },
  unknownModel: {
    status: 404,
    body: {
      error: {
        code: "model_not_found",
        message: "The model `openai.nope-1:0` does not exist.",
      },
    },
  },
} satisfies Record<string, RecordedAnswer>;
