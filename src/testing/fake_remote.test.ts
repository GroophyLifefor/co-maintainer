/** The wire behavior of the fake remote server: every route's status, content
 * type and body text, and what it records about each request. */
import { test } from "node:test";
import { deepStrictEqual } from "node:assert";
import { request } from "node:https";
import { TLS_CERT_PEM } from "./fixtures/tls_cert.ts";
import {
  startFakeRemote,
  type FakeRemote,
  type FakeRemoteOptions,
} from "./fake_remote.ts";

type Answer = [status: number, contentType: string | undefined, body: string];

function call(
  remote: FakeRemote,
  path: string,
  body = "",
  headers: Record<string, string> = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${remote.url}${path}`,
      { method: "POST", ca: TLS_CERT_PEM, headers },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () =>
          resolve([res.statusCode ?? 0, res.headers["content-type"], text]),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function json(status: number, body: string): Answer {
  return [status, "application/json", body];
}

async function withRemote(
  options: FakeRemoteOptions,
  run: (remote: FakeRemote) => Promise<void>,
): Promise<void> {
  const remote = await startFakeRemote(options);
  try {
    await run(remote);
  } finally {
    await remote.close();
  }
}

const HANDSHAKE = "/api/remote/handshake";
const REVIEWS = "/api/remote/reviews";
const GUIDES = "/api/remote/guides";
const SYNC = "/api/remote/reviews/rev_1/sync";

test("fake remote: the default answer of every route", async () => {
  await withRemote({}, async (remote) => {
    deepStrictEqual(
      await call(remote, HANDSHAKE),
      json(
        200,
        '{"schemaVersion":1,"minClientSchema":1,"serverVersion":"0.5.0","repo":{"fullName":"owner/repo","defaultBranch":"main"},"sync":{"intervalSeconds":1,"timeoutSeconds":10},"limits":{"maxBodyBytes":52428800}}',
      ),
    );
    deepStrictEqual(
      await call(remote, REVIEWS),
      json(202, '{"schemaVersion":1,"jobId":"job_1","reviewId":"rev_1"}'),
    );
    deepStrictEqual(
      await call(remote, `${GUIDES}?repo=owner%2Frepo`),
      json(
        200,
        '{"schemaVersion":1,"repo":{"fullName":"owner/repo"},"guideBuiltAt":null,"guides":[]}',
      ),
    );
    deepStrictEqual(
      await call(remote, SYNC),
      json(
        200,
        '{"schemaVersion":1,"status":"done","logs":[],"result":{"findings":[],"summary":{}},"abort":null}',
      ),
    );
    deepStrictEqual(
      await call(remote, `${REVIEWS}/rev_1`),
      json(404, '{"error":{"code":"not_found","message":"no such path"}}'),
    );
  });
});

test("fake remote: options change the answers, the last sync repeats", async () => {
  const options: FakeRemoteOptions = {
    repo: "a/b",
    handshake: { features: ["x"] },
    guides: { guides: [1] },
    sync: [{ n: 1 }, { n: 2 }],
  };
  await withRemote(options, async (remote) => {
    deepStrictEqual(
      await call(remote, HANDSHAKE),
      json(
        200,
        '{"schemaVersion":1,"minClientSchema":1,"serverVersion":"0.5.0","repo":{"fullName":"a/b","defaultBranch":"main"},"sync":{"intervalSeconds":1,"timeoutSeconds":10},"limits":{"maxBodyBytes":52428800},"features":["x"]}',
      ),
    );
    deepStrictEqual(
      await call(remote, GUIDES),
      json(
        200,
        '{"schemaVersion":1,"repo":{"fullName":"a/b"},"guideBuiltAt":null,"guides":[1]}',
      ),
    );
    deepStrictEqual(await call(remote, SYNC), json(200, '{"n":1}'));
    deepStrictEqual(await call(remote, SYNC), json(200, '{"n":2}'));
    deepStrictEqual(await call(remote, SYNC), json(200, '{"n":2}'));
  });
});

test("fake remote: each refusal has its own status and error", async () => {
  const refusal = { status: 409, code: "c", message: "m" };
  const options: FakeRemoteOptions = {
    handshakeRefusal: refusal,
    submitRefusal: refusal,
    syncRefusal: refusal,
  };
  await withRemote(options, async (remote) => {
    const expected = json(
      409,
      '{"error":{"code":"c","message":"m","requestId":"fake"}}',
    );
    deepStrictEqual(await call(remote, HANDSHAKE), expected);
    deepStrictEqual(await call(remote, REVIEWS), expected);
    deepStrictEqual(await call(remote, SYNC), expected);
  });
  await withRemote(
    { handshakeRefusal: { status: 502, message: "m" } },
    async (remote) => {
      deepStrictEqual(
        await call(remote, HANDSHAKE),
        json(502, '{"error":{"message":"m","requestId":"fake"}}'),
      );
    },
  );
});

test("fake remote: refuse answers every path the same way", async () => {
  await withRemote({ refuse: 401 }, async (remote) => {
    const expected = json(
      401,
      '{"error":{"code":"token_invalid","message":"invalid or missing token","requestId":"fake"}}',
    );
    for (const path of [HANDSHAKE, REVIEWS, GUIDES, SYNC, "/nope"]) {
      deepStrictEqual(await call(remote, path), expected);
    }
    deepStrictEqual(remote.requests.length, 5);
  });
});

test("fake remote: records path, authorization and body in order", async () => {
  await withRemote({}, async (remote) => {
    await call(remote, HANDSHAKE, '{"a":1}', { authorization: "Bearer t" });
    await call(remote, "/text?q=1", "not json");
    await call(remote, REVIEWS);
    deepStrictEqual(remote.requests, [
      { path: HANDSHAKE, authorization: "Bearer t", body: { a: 1 } },
      { path: "/text?q=1", authorization: undefined, body: "not json" },
      { path: REVIEWS, authorization: undefined, body: undefined },
    ]);
  });
});
