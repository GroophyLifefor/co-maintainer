/** Every dashboard response carries the same three security headers. The
 * requests go over a real socket, the way `serve` answers a browser. */
import { createServer } from "node:net";
import { test } from "node:test";
import { createApp } from "./app.ts";
import { serveHttp } from "./http.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { writeUserConfig } from "../config.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";

const PASSWORD = "security-headers-test";

const EXPECTED = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // punctuation: code, a Content-Security-Policy separates its directives with semicolons
  "content-security-policy":
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
};

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("no free port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

type Get = (
  path: string,
  headers?: Record<string, string>,
) => Promise<Response>;

async function withServer(
  fn: (get: Get, cookie: string) => Promise<void>,
): Promise<void> {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({ auth: "gh", ai: "none" });
      const app = createApp({ password: PASSWORD });
      const port = await freePort();
      const server = serveHttp(
        (request, remoteAddr) => app.fetch(request, remoteAddr),
        port,
      );
      try {
        await server.ready;
        const base = `http://127.0.0.1:${port}`;
        const login = await fetch(`${base}/login`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `password=${PASSWORD}&next=/`,
          redirect: "manual",
        });
        await login.body?.cancel();
        const cookie = (login.headers.get("set-cookie") ?? "").match(
          /^cm=[^;]+/,
        )?.[0];
        if (!cookie) throw new Error(`sign-in failed: ${login.status}`);
        await fn(
          (path, headers = {}) =>
            fetch(`${base}${path}`, { headers, redirect: "manual" }),
          cookie,
        );
      } finally {
        await server.shutdown();
      }
    } finally {
      await closeAppDb();
    }
  });
}

/** `Headers.get` joins repeats with a comma, so a header written twice fails
 * the exact comparison too. */
async function check(
  response: Response,
  status: number,
  label: string,
): Promise<void> {
  await response.body?.cancel();
  if (response.status !== status) {
    throw new Error(`${label}: status ${response.status}, expected ${status}`);
  }
  for (const [name, value] of Object.entries(EXPECTED)) {
    const got = response.headers.get(name);
    if (got !== value) {
      throw new Error(`${label}: ${name} is ${got}, expected ${value}`);
    }
  }
}

test("the home page, API routes and static files carry the security headers", async () => {
  await withServer(async (get, cookie) => {
    await check(await get("/", { cookie }), 200, "home");
    await check(await get("/api/me", { cookie }), 200, "/api/me");
    await check(await get("/api/health"), 200, "/api/health");
    await check(await get("/api/me"), 401, "/api/me signed out");
    for (const path of ["/client.js", "/styles.css", "/logo.png"]) {
      await check(await get(path), 200, path);
    }
  });
});

test("the login page and the error pages carry the security headers", async () => {
  await withServer(async (get, cookie) => {
    const browser = { accept: "text/html" };
    await check(await get("/login"), 200, "login page");
    await check(await get("/nothing-here", browser), 404, "signed out 404");
    await check(
      await get("/nothing-here", { ...browser, cookie }),
      404,
      "signed in 404",
    );
  });
});
