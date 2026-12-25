/** A login request with X-Forwarded-For while trustProxy is off is named in the
 * server log, once per process. The tests in this file run in order: the
 * trusted server goes first, because the warning cannot come back once said. */
import { test } from "node:test";
import { createApp } from "./app.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv, tempDirSync } from "../testing/runtime.ts";

isolateTestFile();

const WARNING =
  "Login requests carry X-Forwarded-For but trustProxy is off: every client shares the proxy address, so one client's wrong passwords lock out everyone. Turn on trustProxy if a proxy you control sits in front.";

const lines: string[] = [];
for (const method of ["log", "info", "warn", "error"] as const) {
  console[method] = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
}

function warnings(): number {
  return lines.filter((line) => line.includes(WARNING)).length;
}

function apiLogin(app: ReturnType<typeof createApp>, forwardedFor?: string) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-requested-with": "co-maintainer",
  };
  if (forwardedFor) headers["x-forwarded-for"] = forwardedFor;
  return app.fetch(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ password: "nope" }),
    }),
    "10.0.0.1",
  );
}

async function withTempDb(fn: () => Promise<void>): Promise<void> {
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  await openAppDb();
  try {
    await fn();
  } finally {
    await closeAppDb();
  }
}

test("a server that trusts its proxy never warns", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: "correct-horse", trustProxy: true });
    await apiLogin(app, "198.51.100.1");
    await apiLogin(app, "198.51.100.2");
    if (warnings() !== 0) throw new Error(`warned ${warnings()} times`);
  });
});

test("with trustProxy off, forwarded login requests warn exactly once", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: "correct-horse" });
    await apiLogin(app);
    if (warnings() !== 0) throw new Error("warned with no X-Forwarded-For");
    const first = await apiLogin(app, "198.51.100.1");
    await apiLogin(app, "198.51.100.2");
    if (warnings() !== 1) throw new Error(`warned ${warnings()} times`);
    if (first.status !== 401) throw new Error(`status ${first.status}`);
  });
});
