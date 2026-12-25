/** Responses the request-level tests cannot reach: redirects, a header that is
 * already set, and the server's own 500. */
import { createServer } from "node:net";
import { test } from "node:test";
import { serveHttp } from "./http.ts";
import { SECURITY_HEADERS, withSecurityHeaders } from "./security_headers.ts";

function expectHeaders(response: Response, label: string): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    const got = response.headers.get(name);
    if (got !== value) throw new Error(`${label}: ${name} is ${got}`);
  }
}

test("a redirect gets the headers and keeps its status and location", () => {
  const response = withSecurityHeaders(
    Response.redirect("http://localhost/login", 303),
  );
  expectHeaders(response, "redirect");
  if (response.status !== 303) throw new Error(`status ${response.status}`);
  if (response.headers.get("location") !== "http://localhost/login") {
    throw new Error("location was lost");
  }
});

test("a header the response already sets is kept and not repeated", () => {
  const response = withSecurityHeaders(
    new Response(null, { headers: { "X-Frame-Options": "SAMEORIGIN" } }),
  );
  const got = response.headers.get("x-frame-options");
  if (got !== "SAMEORIGIN") throw new Error(`x-frame-options is ${got}`);
});

test("the 500 for an app that throws carries the headers", async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("no free port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const server = serveHttp(() => {
    throw new Error("boom");
  }, address.port);
  try {
    await server.ready;
    const response = await fetch(`http://127.0.0.1:${address.port}/`);
    await response.body?.cancel();
    if (response.status !== 500) throw new Error(`status ${response.status}`);
    expectHeaders(response, "500");
  } finally {
    await server.shutdown();
  }
});
