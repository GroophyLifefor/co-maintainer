import { test, type TestContext } from "node:test";
import { createApp } from "./app.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { Database, Statement } from "../store/sqlite.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

// `healthRead` is the seam these tests need: an optional `createApp`
// dependency, `() => Promise<unknown>`, that stands in for the read of the app
// database. The 2 second limit applies to it as to the real read.

const DRIVER_TEXT = "disk I/O error at /var/secret/app.db";
const REASON = "database unavailable";

async function withTempDb(fn: () => Promise<void>): Promise<void> {
  const original = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  try {
    await openAppDb();
    await fn();
  } finally {
    await closeAppDb();
    if (original === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", original);
  }
}

async function health(app: ReturnType<typeof createApp>) {
  // Holds the event loop open while a read that never ends is waited on.
  const alive = setInterval(() => {}, 1_000);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const started = performance.now();
    const response = await Promise.race([
      app.fetch(new Request("http://localhost/api/health")),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error("health did not answer in 4.5 seconds")),
          4_500,
        );
      }),
    ]);
    const elapsed = performance.now() - started;
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text, elapsed };
  } finally {
    clearTimeout(deadline);
    clearInterval(alive);
  }
}

function expectUnavailable(
  got: Awaited<ReturnType<typeof health>>,
  hidden: string[] = [],
): void {
  if (got.status !== 503) throw new Error(`status ${got.status}: ${got.text}`);
  if (got.body.ok !== false) throw new Error(`ok is not false: ${got.text}`);
  if (got.body.reason !== REASON) {
    throw new Error(`reason is not '${REASON}': ${got.text}`);
  }
  for (const part of hidden) {
    if (got.text.includes(part)) {
      throw new Error(`the body carries driver text: ${got.text}`);
    }
  }
}

function breakReads(t: TestContext): void {
  const fail = () => {
    throw new Error(DRIVER_TEXT);
  };
  t.mock.method(Database.prototype, "prepare", fail);
  t.mock.method(Database.prototype, "exec", fail);
  t.mock.method(Statement.prototype, "get", fail);
  t.mock.method(Statement.prototype, "all", fail);
}

test("a readable database answers 200 with ok true", async () => {
  await withTempDb(async () => {
    const got = await health(createApp({ password: "correct-horse" }));
    if (got.status !== 200) throw new Error(`status ${got.status}`);
    if (got.body.ok !== true) throw new Error(`ok is not true: ${got.text}`);
    if (!got.body.version) throw new Error("no version");
  });
});

test("a database that is not open answers 503", async () => {
  const got = await health(createApp({ password: "correct-horse" }));
  expectUnavailable(got, ["app.db", "openAppDb"]);
});

test("a database closed after it was open answers 503", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: "correct-horse" });
    await closeAppDb();
    expectUnavailable(await health(app), ["app.db", "openAppDb"]);
  });
});

test("an unreadable database answers 503 without the driver message", async (t) => {
  await withTempDb(async () => {
    const app = createApp({ password: "correct-horse" });
    breakReads(t);
    expectUnavailable(await health(app), ["disk I/O", "/var/secret"]);
  });
});

test("a rejected read answers 503 without the driver message", async () => {
  await withTempDb(async () => {
    const app = createApp({
      password: "correct-horse",
      healthRead: () =>
        Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432")),
    });
    expectUnavailable(await health(app), ["ECONNREFUSED", "10.0.0.5"]);
  });
});

test("a read that never ends answers 503 after the 2 second limit", async () => {
  await withTempDb(async () => {
    const app = createApp({
      password: "correct-horse",
      healthRead: () => new Promise(() => {}),
    });
    const got = await health(app);
    expectUnavailable(got);
    if (got.elapsed < 1_900) {
      throw new Error(`gave up after ${got.elapsed} ms, before the limit`);
    }
  });
});

test("a read slower than the limit answers 503", async () => {
  await withTempDb(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const app = createApp({
      password: "correct-horse",
      healthRead: () =>
        new Promise((done) => {
          timer = setTimeout(done, 3_000);
        }),
    });
    try {
      expectUnavailable(await health(app));
    } finally {
      clearTimeout(timer);
    }
  });
});

test("a slow read inside the limit still answers 200", async () => {
  await withTempDb(async () => {
    const app = createApp({
      password: "correct-horse",
      healthRead: () => new Promise((done) => setTimeout(done, 1_000)),
    });
    const got = await health(app);
    if (got.status !== 200) throw new Error(`status ${got.status}`);
    if (got.elapsed < 900) throw new Error("healthRead was not waited on");
  });
});
