/** The fetch `installFetch` puts in place: what each destination answers, what
 * it records and in which order, on success and on every failure. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAi } from "./fake_ai.ts";
import { installFetch, REMOTE_URL } from "./fetch.ts";
import { Faults } from "./faults.ts";
import type { RouteRequest, RouteResult } from "./github.ts";
import { Trace } from "./trace.ts";
import type { World } from "./world.ts";

const SECRET = "sim-secret-value";
const GITHUB = "https://api.github.com";
const CHAT = "https://openrouter.ai/api/v1/chat/completions";

type Options = { ai?: "fake" | "live"; live?: typeof fetch };

async function withFetch(
  run: (context: {
    trace: Trace;
    faults: Faults;
    fakeAi: FakeAi;
    routed: RouteRequest[];
    events: string[];
  }) => Promise<void>,
  { ai = "fake", live }: Options = {},
): Promise<void> {
  const real = globalThis.fetch;
  const before: typeof fetch =
    live ?? (() => Promise.reject(new Error("the real network")));
  try {
    globalThis.fetch = before;
    const events: string[] = [];
    const routed: RouteRequest[] = [];
    const trace = new Trace(performance.now());
    trace.step = "judge";
    const faults = new Faults();
    const take = faults.take.bind(faults);
    faults.take = (call, step) => {
      events.push(`fault ${call.target}`);
      return take(call, step);
    };
    const fakeAi = new FakeAi();
    const world = {
      secretValues() {
        events.push("secrets");
        return [{ name: "GitHub token", value: SECRET, hosts: [] }];
      },
      github: {
        route(request: RouteRequest): RouteResult | undefined {
          events.push("route");
          routed.push(request);
          if (request.url.pathname === "/missing") return undefined;
          if (request.url.pathname.endsWith("/access_tokens")) {
            return { status: 201, body: { token: "minted-token", id: 1 } };
          }
          return {
            status: 200,
            body: { ok: true },
            headers: { "x-route": "1" },
          };
        },
        rateHeaders() {
          events.push("rate headers");
          return { "x-ratelimit-limit": "5000", "x-route": "0" };
        },
      },
    } as unknown as World;
    const restore = installFetch({ world, trace, ai, fakeAi, faults });
    try {
      await run({ trace, faults, fakeAi, routed, events });
    } finally {
      restore();
      assert.equal(globalThis.fetch, before);
    }
  } finally {
    globalThis.fetch = real;
  }
}

/** A record without its two timings, keys kept in the order written. */
function untimed(records: object[]): string[] {
  return records.map((record) => {
    const { startMs, ms, ...rest } = record as {
      startMs: number;
      ms?: number;
    };
    assert.equal(typeof startMs, "number");
    if (ms !== undefined) assert.equal(typeof ms, "number");
    return JSON.stringify(rest);
  });
}

const chat = (content = "hello") => ({
  method: "POST",
  body: JSON.stringify({ messages: [{ role: "user", content }] }),
});

test("GitHub: the routed answer, its headers and its record", async () => {
  await withFetch(async ({ trace, routed, events }) => {
    const response = await fetch(`${GITHUB}/repos/a/b`, {
      method: "post",
      headers: { authorization: `Bearer ${SECRET}` },
      body: '{"query":"q"}',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-route"), "1");
    assert.equal(response.headers.get("x-ratelimit-limit"), "5000");
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(routed[0]!.token, SECRET);
    assert.equal(routed[0]!.method, "POST");
    assert.deepEqual(events, [
      "secrets",
      "fault github",
      "route",
      "rate headers",
    ]);
    assert.deepEqual(untimed(trace.credentials), [
      '{"step":"judge","host":"api.github.com","secret":"GitHub token"}',
    ]);
    assert.deepEqual(untimed(trace.github), [
      `{"step":"judge","method":"POST","url":"${GITHUB}/repos/a/b","status":200,"request":{"query":"q"},"response":{"ok":true},"handled":true,"via":"fetch"}`,
    ]);
  });
});

test("GitHub: a Request object, a missing route and a minted token", async () => {
  await withFetch(async ({ trace }) => {
    await fetch(
      new Request(`${GITHUB}/x`, { method: "PUT", body: "plain text" }),
    );
    const missing = await fetch(`${GITHUB}/missing`);
    const minted = await fetch(`${GITHUB}/app/installations/1/access_tokens`);
    const message = "Not Found (e2e:simulate has no route for GET /missing)";
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { message });
    assert.deepEqual(await minted.json(), { token: "minted-token", id: 1 });
    assert.deepEqual(untimed(trace.github), [
      `{"step":"judge","method":"PUT","url":"${GITHUB}/x","status":200,"request":"plain text","response":{"ok":true},"handled":true,"via":"fetch"}`,
      `{"step":"judge","method":"GET","url":"${GITHUB}/missing","status":404,"request":null,"response":{"message":"${message}"},"handled":false,"via":"fetch"}`,
      `{"step":"judge","method":"GET","url":"${GITHUB}/app/installations/1/access_tokens","status":201,"request":null,"response":{"token":"[minted]","id":1},"handled":true,"via":"fetch"}`,
    ]);
  });
});

test("GitHub: faults", async () => {
  await withFetch(async ({ trace, faults, routed }) => {
    faults.add({ target: "github", kind: "slow", ms: 1 });
    assert.equal((await fetch(`${GITHUB}/slow`)).status, 200);
    assert.equal(routed.length, 1);

    faults.add({ target: "github", kind: "timeout" });
    await assert.rejects(fetch(`${GITHUB}/t`), {
      name: "TypeError",
      message: "fetch failed",
    });
    faults.add({ target: "github", kind: 422, headers: { "x-f": "1" } });
    const failed = await fetch(`${GITHUB}/s`);
    assert.equal(failed.status, 422);
    assert.equal(failed.headers.get("x-f"), "1");
    faults.add({ target: "github", kind: "rate-limit" });
    const limited = await fetch(`${GITHUB}/r`);
    assert.equal(limited.status, 403);
    assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
    assert.equal(routed.length, 1);

    let settled = false;
    for (const landed of [false, true]) {
      faults.add({ target: "github", kind: "hang", landed });
      void fetch(`${GITHUB}/h`).finally(() => (settled = true));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false);
    assert.equal(routed.length, 2);

    const record = (path: string, status: number, rest: string) =>
      `{"step":"judge","method":"GET","url":"${GITHUB}/${path}","request":null,"handled":true,"via":"fetch",${rest.replace("STATUS", String(status))}}`;
    assert.deepEqual(untimed(trace.github).slice(1), [
      record("t", 0, '"fault":"timeout","status":STATUS,"response":null'),
      record(
        "s",
        422,
        '"fault":"422","status":STATUS,"response":{"message":"Unprocessable Entity","label":"github 422"}',
      ),
      record(
        "r",
        403,
        '"fault":"rate-limit","status":STATUS,"response":{"message":"API rate limit exceeded","label":"github rate-limit"}',
      ),
      record("h", 0, '"fault":"hang","status":STATUS,"response":null'),
      record("h", 200, '"fault":"hang","status":STATUS,"response":null'),
    ]);
  });
});

test("AI: the fake answers the model list, a completion and a cut body", async () => {
  await withFetch(async ({ trace, fakeAi }) => {
    const models = await fetch("https://openrouter.ai/api/v1/models");
    assert.deepEqual(await models.json(), { data: [] });
    const unscripted = await fetch(CHAT, chat());
    await unscripted.text();
    fakeAi.use({ name: "cut", reply: { cutOff: "half an ans" } });
    const cut = await fetch(CHAT, chat());
    assert.equal(cut.status, 200);
    await assert.rejects(cut.text(), { name: "TypeError" });
    assert.equal(trace.ai.length, 3);
    assert.equal(trace.ai[0]!.rule, "models");
    assert.equal(trace.ai[1]!.unscripted, true);
    assert.equal(trace.ai[1]!.status, unscripted.status);
    assert.equal(trace.ai[2]!.rule, "cut");
    assert.deepEqual(Object.keys(trace.ai[2]!), [
      "step",
      "startMs",
      "method",
      "url",
      "job",
      "mode",
      "status",
      "ms",
      "request",
      "response",
      "rule",
    ]);
  });
});

test("AI: faults", async () => {
  await withFetch(async ({ trace, faults }) => {
    faults.add({ target: "ai", kind: "slow", ms: 1 });
    await (await fetch(CHAT, chat())).text();
    assert.equal(trace.ai[0]!.fault, undefined);

    faults.add({ target: "ai", kind: "timeout" });
    await assert.rejects(fetch(CHAT, chat()), { message: "fetch failed" });
    faults.add({ target: "ai", kind: "rate-limit" });
    const limited = await fetch(CHAT, chat());
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "0");
    faults.add({ target: "ai", kind: "500" });
    assert.equal((await fetch(CHAT, chat())).status, 500);
    assert.deepEqual(
      trace.ai.slice(1).map((call) => [call.status, call.fault, call.mode]),
      [
        [0, "timeout", "fake"],
        [429, "rate-limit", "fake"],
        [500, "500", "fake"],
      ],
    );
    assert.deepEqual(trace.ai[2]!.response, {
      error: { message: "Rate limit exceeded", label: "ai rate-limit" },
    });
    assert.deepEqual(Object.keys(trace.ai[2]!), [
      "step",
      "startMs",
      "method",
      "url",
      "job",
      "mode",
      "status",
      "ms",
      "request",
      "response",
      "fault",
    ]);
  });
});

test("AI: live passes the call on as it came and records the answer", async () => {
  const seen: unknown[][] = [];
  const live: typeof fetch = async (...args) => {
    seen.push(args);
    return new Response('{"from":"provider"}', { status: 201 });
  };
  await withFetch(
    async ({ trace, faults }) => {
      const init = chat();
      const response = await fetch(CHAT, init);
      assert.deepEqual(await response.json(), { from: "provider" });
      assert.equal(seen[0]![0], CHAT);
      assert.equal(seen[0]![1], init);
      faults.add({ target: "ai", kind: "500" });
      assert.equal((await fetch(CHAT, init)).status, 500);
      assert.equal(seen.length, 1);
      assert.deepEqual(
        trace.ai.map((call) => [call.mode, call.status]),
        [
          ["live", 201],
          ["live", 500],
        ],
      );
      assert.deepEqual(trace.ai[0]!.response, { from: "provider" });
    },
    { ai: "live", live },
  );
});

test("remote: the real routes and faults", async () => {
  await withFetch(async ({ trace, faults }) => {
    const answered = await fetch(`${REMOTE_URL}/api/remote/nothing`);
    const text = await answered.text();
    faults.add({ target: "remote", kind: "slow", ms: 1 });
    assert.equal(
      (await fetch(`${REMOTE_URL}/api/remote/nothing`)).status,
      answered.status,
    );
    faults.add({ target: "remote", kind: "timeout" });
    await assert.rejects(fetch(`${REMOTE_URL}/a`), {
      message: "fetch failed",
    });
    faults.add({ target: "remote", kind: "404", message: "gone" });
    assert.equal((await fetch(`${REMOTE_URL}/b`)).status, 404);
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    assert.deepEqual(trace.remote[0]!.response, parsed);
    assert.deepEqual(untimed(trace.remote).slice(2), [
      `{"step":"judge","method":"GET","url":"${REMOTE_URL}/a","request":null,"status":0,"response":null,"fault":"timeout"}`,
      `{"step":"judge","method":"GET","url":"${REMOTE_URL}/b","request":null,"status":404,"response":{"message":"gone","label":"remote 404"},"fault":"404"}`,
    ]);
  });
});

test("faults see the GraphQL query and the AI prompt", async () => {
  await withFetch(async ({ faults }) => {
    faults.add({ target: "github", kind: 502, query: "viewer" });
    faults.add({ target: "ai", kind: 503, prompt: "needle" });
    const query = (text: string) =>
      fetch(`${GITHUB}/graphql`, {
        method: "POST",
        body: JSON.stringify({ query: text }),
      });
    assert.equal((await query("repository")).status, 200);
    assert.equal((await query("viewer")).status, 502);
    const other = await fetch(CHAT, chat("hay"));
    await other.text();
    assert.notEqual(other.status, 503);
    assert.equal((await fetch(CHAT, chat("a needle"))).status, 503);
  });
});

test("anything else is refused and recorded as a leak", async () => {
  await withFetch(async ({ trace, events }) => {
    const refused = [
      ["GET", "https://example.com/p?q=1", "https://example.com/p"],
      ["DELETE", CHAT, CHAT],
    ] as const;
    for (const [method, url, shown] of refused) {
      await assert.rejects(fetch(url, { method }), {
        name: "TypeError",
        message: `e2e:simulate refused a network call to ${method} ${shown}`,
      });
    }
    assert.deepEqual(untimed(trace.leaks), [
      '{"step":"judge","method":"GET","url":"https://example.com/p?q=1"}',
      `{"step":"judge","method":"DELETE","url":"${CHAT}"}`,
    ]);
    assert.deepEqual(events, ["secrets", "secrets", "fault ai"]);
  });
});
