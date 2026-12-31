import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { startFakeOidc, type FakeOidc } from "./fake_oidc.ts";

const REDIRECT = "http://127.0.0.1:9/callback";
const AFTER = "http://127.0.0.1:9/signed-out";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const START = Date.UTC(2027, 0, 1);

async function withIdp(run: (idp: FakeOidc) => Promise<void>): Promise<void> {
  const idp = await startFakeOidc({
    clientId: "co-maintainer",
    clientSecret: "test-secret",
    redirectUris: [REDIRECT],
    postLogoutRedirectUris: [AFTER],
    users: [
      { sub: "u-1", email: "ada@example.test", name: "Ada", groups: ["eng"] },
    ],
  });
  try {
    await run(idp);
  } finally {
    await idp.close();
  }
}

async function call(idp: FakeOidc, path: string, init: RequestInit = {}) {
  const response = await fetch(`${idp.issuer}${path}`, {
    redirect: "manual",
    ...init,
  });
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    location: response.headers.get("location"),
    text: await response.text(),
  };
}

function form(fields: Record<string, string>): RequestInit {
  return { method: "POST", body: new URLSearchParams(fields) };
}

const CLIENT = { client_id: "co-maintainer", client_secret: "test-secret" };

function authorizePath(extra: Record<string, string> = {}): string {
  return `/authorize?${new URLSearchParams({
    client_id: "co-maintainer",
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: CHALLENGE,
    state: "st",
    nonce: "no",
    ...extra,
  })}`;
}

function decode(part: string): string {
  return Buffer.from(part, "base64url").toString("utf8");
}

test("discovery and the key set answer the same bodies, whatever the method", async () => {
  await withIdp(async (idp) => {
    const i = idp.issuer;
    for (const method of ["GET", "POST"]) {
      const found = await call(idp, "/.well-known/openid-configuration", {
        method,
      });
      assert.equal(found.status, 200);
      assert.equal(found.type, "application/json");
      assert.equal(
        found.text,
        JSON.stringify({
          issuer: i,
          authorization_endpoint: `${i}/authorize`,
          token_endpoint: `${i}/token`,
          userinfo_endpoint: `${i}/userinfo`,
          jwks_uri: `${i}/jwks`,
          end_session_endpoint: `${i}/logout`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["openid", "email", "profile", "offline_access"],
        }),
      );
      const keys = await call(idp, "/jwks", { method });
      assert.equal(keys.status, 200);
      const [key] = JSON.parse(keys.text).keys;
      assert.deepEqual(Object.keys(key), [
        "kty",
        "n",
        "e",
        "kid",
        "alg",
        "use",
      ]);
    }
  });
});

test("the tokens carry the same fields, claims and lifetimes", async () => {
  await withIdp(async (idp) => {
    const back = await call(idp, authorizePath(), { method: "POST" });
    assert.equal(back.status, 302);
    const location = new URL(back.location!);
    assert.deepEqual([...location.searchParams.keys()], ["state", "code"]);
    const code = location.searchParams.get("code")!;
    assert.match(code, /^code-[0-9a-f]{24}$/);

    // The client signs in with the Basic header, not the form.
    const answer = await call(idp, "/token", {
      ...form({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        redirect_uri: REDIRECT,
      }),
      headers: {
        authorization: `Basic ${Buffer.from("co-maintainer:test-secret").toString("base64")}`,
      },
    });
    assert.equal(answer.status, 200);
    const tokens = JSON.parse(answer.text);
    assert.deepEqual(Object.keys(tokens), [
      "token_type",
      "access_token",
      "expires_in",
      "refresh_token",
      "id_token",
    ]);
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 300);
    assert.match(tokens.access_token, /^at-[0-9a-f]{24}$/);
    assert.match(tokens.refresh_token, /^rt-[0-9a-f]{24}$/);
    const claims = JSON.parse(decode(tokens.id_token.split(".")[1]));
    assert.match(claims.sid, /^sid-[0-9a-f]{12}$/);
    assert.equal(
      JSON.stringify(claims),
      JSON.stringify({
        iss: idp.issuer,
        sub: "u-1",
        aud: "co-maintainer",
        iat: START / 1000,
        exp: START / 1000 + 300,
        auth_time: START / 1000,
        nonce: "no",
        email: "ada@example.test",
        name: "Ada",
        groups: ["eng"],
        sid: claims.sid,
      }),
    );

    const bearer = {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    };
    idp.advance(300_000);
    const info = await call(idp, "/userinfo", bearer);
    assert.equal(
      info.text,
      '{"sub":"u-1","email":"ada@example.test","name":"Ada","groups":["eng"]}',
    );
    idp.advance(1);
    const late = await call(idp, "/userinfo", bearer);
    assert.deepEqual(
      [late.status, late.text],
      [401, '{"error":"invalid_token"}'],
    );
  });
});

test("the failure answers are the same for each endpoint", async () => {
  await withIdp(async (idp) => {
    const cases: [string, RequestInit, number, string][] = [
      ["/nowhere", {}, 404, '{"error":"not_found"}'],
      ["/token", {}, 404, '{"error":"not_found"}'],
      ["/token", form({}), 401, '{"error":"invalid_client"}'],
      [
        "/token",
        form({ ...CLIENT, grant_type: "password" }),
        400,
        '{"error":"unsupported_grant_type"}',
      ],
      [
        "/token",
        form({ ...CLIENT, grant_type: "authorization_code", code: "none" }),
        400,
        '{"error":"invalid_grant"}',
      ],
      [
        "/token",
        form({ ...CLIENT, grant_type: "refresh_token" }),
        400,
        '{"error":"invalid_grant"}',
      ],
      ["/userinfo", {}, 401, '{"error":"invalid_token"}'],
      ["/authorize", {}, 400, '{"error":"invalid_request"}'],
      ["/logout", {}, 200, '{"loggedOut":false}'],
      ["/logout?id_token_hint=a.%21.c", {}, 200, '{"loggedOut":false}'],
    ];
    for (const [path, init, status, text] of cases) {
      const got = await call(idp, path, init);
      assert.deepEqual(
        [got.status, got.type, got.text],
        [status, "application/json", text],
        path,
      );
    }
    const bad = await call(
      idp,
      authorizePath({ code_challenge_method: "plain" }),
    );
    assert.equal(bad.status, 302);
    assert.equal(bad.location, `${REDIRECT}?state=st&error=invalid_request`);
    assert.deepEqual(idp.requests, [
      "GET /nowhere",
      "GET /token",
      "POST /token",
      "POST /token",
      "POST /token",
      "POST /token",
      "GET /userinfo",
      "GET /authorize",
      "GET /logout",
      "GET /logout",
      "GET /authorize",
    ]);
  });
});

test("a body over the limit is answered with 413 and a closed connection", async () => {
  await withIdp(async (idp) => {
    const got = await new Promise<unknown[]>((resolve, reject) => {
      const request = httpRequest(
        `${idp.issuer}/token`,
        { method: "POST" },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve([response.statusCode, response.headers.connection, text]),
          );
        },
      );
      request.on("error", reject);
      request.end("x".repeat(64 * 1024 + 1));
    });
    assert.deepEqual(got, [413, "close", '{"error":"too_large"}']);
  });
});
