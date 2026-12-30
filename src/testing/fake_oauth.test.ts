import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { startFakeOAuth, type FakeOAuth } from "./fake_oauth.ts";

async function withFake(run: (fake: FakeOAuth) => Promise<void>) {
  const fake = await startFakeOAuth();
  try {
    await run(fake);
  } finally {
    await fake.close();
  }
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

async function answer(response: Response) {
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    body: await response.text(),
  };
}

function json(status: number, value: unknown) {
  return { status, type: "application/json", body: JSON.stringify(value) };
}

async function authorize(fake: FakeOAuth, query: string) {
  const response = await fetch(`${fake.url}/api/accounts/authorize${query}`, {
    redirect: "manual",
  });
  assert.equal(response.status, 302);
  return response.headers.get("location") ?? "";
}

async function token(fake: FakeOAuth, params: Record<string, string>) {
  const response = await fetch(`${fake.url}/api/accounts/oauth/token`, {
    method: "POST",
    body: new URLSearchParams(params),
  });
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, string>;
}

test("discovery and keys: the token signature verifies with the served key", () =>
  withFake(async (fake) => {
    assert.deepEqual(
      await answer(await fetch(`${fake.url}/.well-known/openid-configuration`)),
      json(200, { jwks_uri: `${fake.url}/jwks` }),
    );
    const jwks = (await (await fetch(`${fake.url}/jwks`)).json()) as {
      keys: Record<string, string>[];
    };
    assert.deepEqual(Object.keys(jwks.keys[0]!), ["kty", "n", "e", "kid"]);
    assert.equal(jwks.keys[0]!.kid, "test");

    const [header, payload, signature] = (
      await token(fake, { grant_type: "refresh_token", client_id: "c" })
    ).id_token!.split(".") as [string, string, string];
    assert.deepEqual(decode(header), { alg: "RS256", kid: "test", typ: "JWT" });
    assert.ok(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        createPublicKey({ key: jwks.keys[0]!, format: "jwk" }),
        Buffer.from(signature, "base64url"),
      ),
    );
  }));

test("authorize and token: redirect, field order, claims and counters", () =>
  withFake(async (fake) => {
    const location = await authorize(
      fake,
      "?redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb&state=s1&nonce=n1",
    );
    const match =
      /^http:\/\/127\.0\.0\.1\/cb\?code=(code_[a-z0-9]+)&state=s1&client_id=oaiapp_test$/.exec(
        location,
      );
    assert.ok(match, location);
    assert.match(
      await authorize(fake, ""),
      /^\?code=code_[a-z0-9]+&state=&client_id=oaiapp_test$/,
    );

    const first = await token(fake, {
      grant_type: "authorization_code",
      client_id: "client",
      code: match[1]!,
    });
    assert.deepEqual(Object.keys(first), [
      "access_token",
      "refresh_token",
      "id_token",
      "token_type",
      "expires_in",
      "scope",
    ]);
    assert.equal(first.access_token, "access_1");
    assert.equal(first.refresh_token, "refresh_1");
    assert.equal(first.token_type, "Bearer");
    assert.equal(first.expires_in, 3600);
    assert.equal(
      first.scope,
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    );
    const claims = decode(first.id_token!.split(".")[1]!);
    assert.deepEqual(Object.keys(claims), [
      "iss",
      "aud",
      "sub",
      "email",
      "exp",
      "nonce",
    ]);
    assert.equal(claims.iss, fake.url);
    assert.equal(claims.aud, "client");
    assert.equal(claims.sub, "user_test");
    assert.equal(claims.email, "test@example.com");
    assert.equal(claims.nonce, "n1");

    const unknown = await token(fake, {
      grant_type: "authorization_code",
      code: "nope",
    });
    const unknownClaims = decode(unknown.id_token!.split(".")[1]!);
    assert.equal(unknownClaims.nonce, "");
    assert.equal(unknownClaims.aud, "");

    fake.omitRefreshIdToken = true;
    fake.expiresIn = 0;
    assert.equal(fake.omitRefreshIdToken, true);
    assert.equal(fake.expiresIn, 0);
    const refreshed = await token(fake, {
      grant_type: "refresh_token",
      code: match[1]!,
    });
    assert.equal("id_token" in refreshed, false);
    assert.equal(refreshed.access_token, "access_3");
    assert.equal(refreshed.expires_in, 0);
    const again = await token(fake, {
      grant_type: "authorization_code",
      code: match[1]!,
    });
    assert.ok(again.id_token);
  }));

test("models, errors and unknown paths", () =>
  withFake(async (fake) => {
    const unauthorized = json(401, { error: { code: "unauthorized" } });
    assert.deepEqual(
      await answer(await fetch(`${fake.url}/models`)),
      unauthorized,
    );
    assert.deepEqual(
      await answer(
        await fetch(`${fake.url}/models`, {
          headers: { authorization: "Bearer other" },
        }),
      ),
      unauthorized,
    );
    assert.deepEqual(
      await answer(
        await fetch(`${fake.url}/models`, {
          headers: { authorization: "Bearer access_1" },
        }),
      ),
      json(200, {
        models: [
          {
            slug: "gpt-6-luna",
            display_name: "GPT-6-Luna",
            visibility: "list",
          },
          { slug: "hidden", display_name: "Hidden", visibility: "hidden" },
        ],
      }),
    );
    assert.deepEqual(
      await answer(await fetch(`${fake.url}/error-status`)),
      json(403, {
        error: { code: "subscription_sharing_user_not_eligible" },
      }),
    );
    assert.deepEqual(await answer(await fetch(`${fake.url}/nothing`)), {
      status: 404,
      type: null,
      body: "",
    });
    assert.deepEqual(fake.requests, []);
  }));

test("responses: unknown model, one 401 and the whole stream", () =>
  withFake(async (fake) => {
    const send = async (model: string) =>
      answer(
        await fetch(`${fake.url}/responses`, {
          method: "POST",
          body: JSON.stringify({ model }),
        }),
      );
    assert.equal(fake.lastResponsesBody, undefined);
    fake.failNextResponses = true;
    assert.deepEqual(
      await send("unknown-model"),
      json(400, {
        error: { code: "model_not_found", message: "no such model" },
      }),
    );
    assert.equal(fake.failNextResponses, true);
    assert.deepEqual(
      await send("first"),
      json(401, { error: { code: "unauthorized" } }),
    );
    assert.equal(fake.failNextResponses, false);
    assert.deepEqual(fake.lastResponsesBody, { model: "first" });

    const events = [
      { type: "response.created" },
      {
        type: "response.output_item.done",
        item: {
          type: "message",
          content: [{ type: "output_text", text: "Hello." }],
        },
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [],
          usage: { input_tokens: 3, output_tokens: 2 },
        },
      },
    ];
    assert.deepEqual(await send("second"), {
      status: 200,
      type: "text/event-stream",
      body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    });
    assert.deepEqual(fake.lastResponsesBody, { model: "second" });
  }));

test("completeSignIn follows the authorize redirect to the callback", () =>
  withFake(async (fake) => {
    const seen: string[] = [];
    const callback = createServer((request, response) => {
      seen.push(request.url ?? "");
      response.end();
    });
    await new Promise<void>((done) => callback.listen(0, "127.0.0.1", done));
    try {
      const { port } = callback.address() as AddressInfo;
      const redirect = encodeURIComponent(`http://127.0.0.1:${port}/cb`);
      await fake.completeSignIn(
        `${fake.url}/api/accounts/authorize?redirect_uri=${redirect}&state=s2`,
      );
      await fake.completeSignIn(`${fake.url}/nothing`);
    } finally {
      callback.close();
    }
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /^\/cb\?code=code_[a-z0-9]+&state=s2&client_id=/);
  }));
