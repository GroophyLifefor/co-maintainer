/** Fake OpenRouter HTTP server for the CLI harness.
 *
 * A real server, not a stubbed `fetch`: the CLI spawns as its own process, so
 * the only way to intercept its calls is a socket it can reach. Point the CLI
 * at it with `CM_OPENROUTER_URL`.
 *
 * Modes are fixed at start: success, bad-model (400), unauthorized (401),
 * rate-limited (429), timeout (never answers), and bad-json (200 with a body
 * that is not the documented shape).
 */
import { createServer, type Server } from "node:http";

export type FakeOpenRouterMode =
  | "success"
  | "bad-model"
  | "unauthorized"
  | "rate-limited"
  | "timeout"
  | "bad-json"
  | "server-error"
  | "unknown-model"
  /** Answers the first `flakyJsonFailures` chat calls with a non-JSON body,
   * then succeeds. Models a one-off model miss so the retry can be
   * exercised end to end. Set the count with `flakyJsonFailures`. */
  | "flaky-json";

export type FakeOpenRouter = {
  url: string;
  /** Every request body the CLI sent, in order. */
  requests: Record<string, unknown>[];
  close: () => Promise<void>;
};

const CHAT_RESPONSE = {
  id: "fake-1",
  choices: [
    {
      finish_reason: "stop",
      message: {
        role: "assistant",
        content: "## Findings\n\nNo actionable findings.\n",
      },
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 },
};

/** A chat completion body carrying `content`. Used when a test needs control
 * over what the model "said" (e.g. the unparseable-output cases). */
function chatReply(
  content: string,
  finishReason = "stop",
  cost = 0,
): { status: number; body: string } {
  const body = {
    ...CHAT_RESPONSE,
    usage: { ...CHAT_RESPONSE.usage, cost },
    choices: [
      {
        finish_reason: finishReason,
        message: { role: "assistant", content },
      },
    ],
  };
  return { status: 200, body: JSON.stringify(body) };
}

/** What a schema-aware model answers a review with: the JSON object
 * the `response_format` asks for. A clean review is `{"findings":[]}`, which
 * renders as `No actionable findings.`, the same shape the Markdown path
 * produced, so downstream tests need no change. */
const REVIEW_JSON = JSON.stringify({ findings: [] });

/** True when the request asked for the findings JSON schema. The CLI only sets
 * `response_format` for a review, so this is how the fake tells a review call
 * from an extraction or section call without looking at the prompt. */
function wantsFindingsJson(body: Record<string, unknown> | undefined): boolean {
  return body?.response_format !== undefined;
}

/** The prompt text of a chat request: system and user messages joined, used to
 * tell an extraction request from a section request so a test can answer each
 * with the shape its parser expects. */
export function promptOf(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages
    .map((message) =>
      message && typeof message === "object" && "content" in message
        ? String((message as { content: unknown }).content)
        : "",
    )
    .join("\n");
}

function reply(mode: FakeOpenRouterMode): { status: number; body: string } {
  switch (mode) {
    case "bad-model":
      return {
        status: 400,
        body: JSON.stringify({ error: { message: "model not found" } }),
      };
    case "unauthorized":
      return {
        status: 401,
        body: JSON.stringify({ error: { message: "Invalid API key" } }),
      };
    case "rate-limited":
      return {
        status: 429,
        body: JSON.stringify({ error: { message: "Rate limit exceeded" } }),
      };
    case "server-error":
      // A 5xx is a runtime failure the CLI cannot fix, so it must reach the top
      // level and exit 3.
      return {
        status: 500,
        body: JSON.stringify({ error: { message: "internal error" } }),
      };
    case "bad-json":
      return { status: 200, body: "not json at all" };
    case "success":
    case "timeout":
    case "unknown-model":
    case "flaky-json":
    default:
      return { status: 200, body: JSON.stringify(CHAT_RESPONSE) };
  }
}

/** The models `config set` can verify against, with the prices the probe
 * estimate reads. The plainer names are what the config tests save, so a
 * `set --high-model=high/model` is accepted. */
const MODELS: { id: string; prompt: string; completion: string }[] = [
  { id: "fake/model", prompt: "0.0000005", completion: "0.0000015" },
  { id: "low/model", prompt: "0.0000002", completion: "0.0000006" },
  { id: "high/model", prompt: "0.000003", completion: "0.000009" },
  { id: "vendor/other", prompt: "0.000001", completion: "0.000002" },
];

/** Answers the `/key` and `/models` calls `config set` makes before writing.
 * A POST to the chat endpoint keeps using {@link reply}. */
function verifyReply(
  path: string,
  mode: FakeOpenRouterMode,
): { status: number; body: string } {
  if (mode === "unauthorized") return reply("unauthorized");
  if (mode === "timeout") return reply("success");
  if (path.endsWith("/key")) {
    return { status: 200, body: JSON.stringify({ data: { label: "fake" } }) };
  }
  const rows =
    mode === "unknown-model"
      ? MODELS.filter((model) => model.id !== "high/model")
      : MODELS;
  return {
    status: 200,
    body: JSON.stringify({
      data: rows.map((model) => ({
        id: model.id,
        pricing: { prompt: model.prompt, completion: model.completion },
      })),
    }),
  };
}

/** Starts the server on an ephemeral port and resolves once it is listening.
 * `flakyJsonFailures` controls how many of the first chat calls fail validation
 * before `flaky-json` starts succeeding. `chatContent` maps a request's prompt
 * text to what the model "says", so a test can answer extraction and section
 * requests with the shape each parser expects. */
export function startFakeOpenRouter(
  mode: FakeOpenRouterMode = "success",
  options: {
    flakyJsonFailures?: number;
    chatContent?: (prompt: string) => string;
    /** The findings JSON object a review call answers with, as a
     * string. Defaults to a clean review. Set it to check that the CLI renders
     * real findings from the structured path end to end. */
    reviewJson?: string;
    /** The `finish_reason` of a review answer. `length` marks it cut off at
     * the token limit. */
    finishReason?: string;
    /** What a `chatContent` answer reports as its cost, in USD. */
    chatCost?: number;
    /** Holds each chat answer this long, so a test can act while the model
     * call is in flight. */
    chatDelayMs?: number;
  } = {},
): Promise<FakeOpenRouter> {
  const flakyJsonFailures = options.flakyJsonFailures ?? 1;
  const reviewJson = options.reviewJson ?? REVIEW_JSON;
  const requests: Record<string, unknown>[] = [];
  let chatCalls = 0;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
        requests.push(parsed);
      } catch {
        requests.push({ __unparsed: raw });
      }
      if (mode === "timeout") return; // Leave the request hanging.
      // The verification calls are GETs to `/key` and `/models`. Everything
      // else is the chat completion the review sends.
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      let failed = false;
      if (mode === "flaky-json" && request.method !== "GET") {
        chatCalls++;
        failed = chatCalls <= flakyJsonFailures;
      }
      // A review asks for the findings schema. Answer it with that shape only
      // when the mode itself would succeed. An error mode must still surface
      // its status so the error paths stay testable. Everything that
      // is not a review keeps the mode's canned reply.
      const base = reply(mode);
      const isReview =
        wantsFindingsJson(parsed) &&
        base.status === 200 &&
        options.chatContent === undefined;
      const { status, body } =
        request.method === "GET"
          ? verifyReply(path, mode)
          : failed
            ? // A valid HTTP response wrapping text the parser cannot use:
              // exactly the shape where the failure is in the model's
              // answer rather than the transport.
              chatReply("I could not find anything useful.")
            : isReview
              ? chatReply(reviewJson, options.finishReason)
              : options.chatContent === undefined
                ? base
                : chatReply(
                    options.chatContent(parsed ? promptOf(parsed) : ""),
                    "stop",
                    options.chatCost,
                  );
      const answer = () => {
        if (response.destroyed) return;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(body);
      };
      if (options.chatDelayMs && request.method !== "GET") {
        setTimeout(answer, options.chatDelayMs);
      } else {
        answer();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("fake OpenRouter did not get a port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/api/v1/chat/completions`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
