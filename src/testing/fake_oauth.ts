/** A local stand-in for the Sign in with ChatGPT endpoints and the plan
 * usage API, for tests. It signs a real id_token with a throwaway RSA key and
 * publishes the matching JWKS, so the flow's signature check runs for real.
 *
 * `completeSignIn` plays the browser: it follows the authorize redirect to the
 * loopback callback. Tests install it with `setBrowserOpener`. */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export type FakeOAuth = {
  url: string;
  requests: string[];
  lastResponsesBody?: Record<string, unknown>;
  /** Set to true to make the next `/responses` call return 401, so a test can
   * exercise the refresh-on-401 path. */
  failNextResponses: boolean;
  /** `expires_in` the token endpoint reports. Set to 0 to make every token
   * immediately stale, so a test can exercise the refresh path. */
  expiresIn: number;
  /** Omit the id_token from refresh responses, as the real endpoint may. */
  omitRefreshIdToken: boolean;
  completeSignIn(authorizeUrl: string): Promise<void>;
  close(): Promise<void>;
};

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** What one running fake keeps between requests. */
type State = {
  jwk: object;
  privateKey: KeyObject;
  pending: Map<string, { nonce: string }>;
  requests: string[];
  lastResponsesBody?: Record<string, unknown>;
  failNextResponses: boolean;
  tokenCalls: number;
  expiresIn: number;
  omitRefreshIdToken: boolean;
  base: string;
};

type Handler = (
  state: State,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) => void | Promise<void>;

function newState(): State {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as object),
    kid: "test",
  };
  return {
    jwk,
    privateKey,
    pending: new Map(),
    requests: [],
    failNextResponses: false,
    tokenCalls: 0,
    expiresIn: 3600,
    omitRefreshIdToken: false,
    base: "",
  };
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function signIdToken(state: State, payload: Record<string, unknown>): string {
  const header = { alg: "RS256", kid: "test", typ: "JWT" };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(
    JSON.stringify(payload),
  )}`;
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(signingInput),
    state.privateKey,
  );
  return `${signingInput}.${b64url(signature)}`;
}

const answerDiscovery: Handler = (state, _request, response) => {
  json(response, { jwks_uri: `${state.base}/jwks` });
};

const answerJwks: Handler = (state, _request, response) => {
  json(response, { keys: [state.jwk] });
};

const answerAuthorize: Handler = (state, _request, response, url) => {
  const code = `code_${Math.random().toString(36).slice(2)}`;
  state.pending.set(code, { nonce: url.searchParams.get("nonce") ?? "" });
  const redirect = url.searchParams.get("redirect_uri") ?? "";
  const location = `${redirect}?code=${code}&state=${
    url.searchParams.get("state") ?? ""
  }&client_id=oaiapp_test`;
  response.writeHead(302, { location });
  response.end();
};

const answerToken: Handler = async (state, request, response) => {
  const params = new URLSearchParams(await readBody(request));
  const clientId = params.get("client_id") ?? "";
  const grant = params.get("grant_type");
  const nonce =
    grant === "authorization_code"
      ? (state.pending.get(params.get("code") ?? "")?.nonce ?? "")
      : "";
  const idToken = signIdToken(state, {
    iss: state.base,
    aud: clientId,
    sub: "user_test",
    email: "test@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce,
  });
  state.tokenCalls += 1;
  const includeIdToken =
    grant === "authorization_code" || !state.omitRefreshIdToken;
  json(response, {
    access_token: `access_${state.tokenCalls}`,
    refresh_token: `refresh_${state.tokenCalls}`,
    ...(includeIdToken ? { id_token: idToken } : {}),
    token_type: "Bearer",
    expires_in: state.expiresIn,
    scope:
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  });
};

const answerModels: Handler = (_state, request, response) => {
  if (
    !String(request.headers.authorization ?? "").startsWith("Bearer access_")
  ) {
    json(response, { error: { code: "unauthorized" } }, 401);
    return;
  }
  json(response, {
    models: [
      { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list" },
      { slug: "hidden", display_name: "Hidden", visibility: "hidden" },
    ],
  });
};

/** The answer stream of a successful `/responses` call. */
function streamResponse(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ type: "response.created" })}\n\n`);
  // The plan usage route sends the output as its own item event and an
  // empty `output` on the terminal response, unlike the standard API.
  response.write(
    `data: ${JSON.stringify({
      type: "response.output_item.done",
      item: {
        type: "message",
        content: [{ type: "output_text", text: "Hello." }],
      },
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
        usage: { input_tokens: 3, output_tokens: 2 },
      },
    })}\n\n`,
  );
  response.end();
}

const answerResponses: Handler = async (state, request, response) => {
  const body = await readBody(request);
  state.lastResponsesBody = JSON.parse(body) as Record<string, unknown>;
  if (state.lastResponsesBody.model === "unknown-model") {
    json(
      response,
      { error: { code: "model_not_found", message: "no such model" } },
      400,
    );
    return;
  }
  if (state.failNextResponses) {
    state.failNextResponses = false;
    json(response, { error: { code: "unauthorized" } }, 401);
    return;
  }
  streamResponse(response);
};

const answerErrorStatus: Handler = (_state, _request, response) => {
  json(
    response,
    { error: { code: "subscription_sharing_user_not_eligible" } },
    403,
  );
};

const answerNotFound: Handler = (_state, _request, response) => {
  response.writeHead(404);
  response.end();
};

function handlerFor(pathname: string): Handler {
  if (pathname === "/.well-known/openid-configuration") return answerDiscovery;
  if (pathname === "/jwks") return answerJwks;
  if (pathname === "/api/accounts/authorize") return answerAuthorize;
  if (pathname === "/api/accounts/oauth/token") return answerToken;
  if (pathname === "/models") return answerModels;
  if (pathname === "/responses") return answerResponses;
  if (pathname === "/error-status") return answerErrorStatus;
  return answerNotFound;
}

export async function startFakeOAuth(): Promise<FakeOAuth> {
  const state = newState();

  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", state.base);
    await handlerFor(url.pathname)(state, request, response, url);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  state.base = `http://127.0.0.1:${address.port}`;

  return {
    url: state.base,
    get requests() {
      return state.requests;
    },
    get lastResponsesBody() {
      return state.lastResponsesBody;
    },
    get failNextResponses() {
      return state.failNextResponses;
    },
    set failNextResponses(value: boolean) {
      state.failNextResponses = value;
    },
    get expiresIn() {
      return state.expiresIn;
    },
    set expiresIn(value: number) {
      state.expiresIn = value;
    },
    get omitRefreshIdToken() {
      return state.omitRefreshIdToken;
    },
    set omitRefreshIdToken(value: boolean) {
      state.omitRefreshIdToken = value;
    },
    async completeSignIn(authorizeUrl: string): Promise<void> {
      const redirect = await fetch(authorizeUrl, { redirect: "manual" });
      const location = redirect.headers.get("location");
      if (location) await fetch(location);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
