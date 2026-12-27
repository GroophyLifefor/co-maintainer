/** The scheduled cleanup of a running `serve`, seen from outside: what is left
 * in app.db, what the server prints and what it answers. The real process is
 * started with a small preload that puts `Date`, `setTimeout` and `setInterval`
 * on a clock the test moves, so a day passes in moments. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { hmacSha256Hex } from "../../server/webhook/signature.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { isolateTestFile } from "../../testing/locations.ts";
import { runtimeExecPath, runtimeRunArgs } from "../../testing/runtime.ts";
import { makeTempDir, remove } from "../../util/runtime.ts";

isolateTestFile();

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SECRET = "cleanup-webhook-secret";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// The clock moves in steps of an hour, so a day takes 24 yields. Intervals
// shorter than a minute (the job worker polls every second) stay on the real
// clock: on the fake one a day would fire them 86,400 times, which took over
// 30 s on Windows. Longer intervals (the daily cleanup), setTimeout and Date
// stay fake.
const CLOCK = `
import { mock } from "node:test";
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
const fakeSetInterval = globalThis.setInterval;
const fakeClearInterval = globalThis.clearInterval;
const real = new WeakSet();
globalThis.setInterval = (fn, ms, ...args) => {
  if ((Number(ms) || 0) >= 60_000) return fakeSetInterval(fn, ms, ...args);
  const timer = realSetInterval(fn, ms, ...args);
  real.add(timer);
  return timer;
};
globalThis.clearInterval = (timer) =>
  timer && typeof timer === "object" && real.has(timer)
    ? realClearInterval(timer)
    : fakeClearInterval(timer);
process.on("message", async ({ ms }) => {
  for (let left = ms; left > 0; left -= ${HOUR}) {
    mock.timers.tick(Math.min(left, ${HOUR}));
    await new Promise((done) => setImmediate(done));
  }
  process.send({ ticked: ms });
});
`;

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Server = {
  port: number;
  db: DatabaseSync;
  output: () => string;
  /** Lines of output that name all three cleaned tables. */
  reports: () => string[];
  waitFor: (
    what: string,
    done: () => boolean,
    seconds?: number,
  ) => Promise<void>;
  /** Moves the server's clock forward. */
  pass: (ms: number) => Promise<void>;
  start: () => void;
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** A migrated, empty app.db in its own folder. `work` seeds it and then calls
 * `start`. */
async function withServe(work: (serve: Server) => Promise<void>) {
  const dir = await makeTempDir({ prefix: "cm-serve-cleanup-" });
  const env = {
    ...process.env,
    CM_CONFIG_PATH: join(dir, "config.json"),
    CM_REPOS_DIR: join(dir, "repos"),
    CM_APP_DB: join(dir, "app.db"),
    CM_CLONES_DIR: join(dir, "clones"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"),
    CM_LOGIN_HINT: undefined,
  };
  writeFileSync(
    env.CM_CONFIG_PATH,
    JSON.stringify({ auth: "gh", ai: "none", githubWebhookSecret: SECRET }),
  );
  writeFileSync(join(dir, "clock.mjs"), CLOCK);
  const previous = process.env.CM_APP_DB;
  process.env.CM_APP_DB = env.CM_APP_DB;
  try {
    await openAppDb();
    await closeAppDb();
  } finally {
    if (previous === undefined) delete process.env.CM_APP_DB;
    else process.env.CM_APP_DB = previous;
  }

  const port = await freePort();
  const db = new DatabaseSync(env.CM_APP_DB, { timeout: 5_000 });
  let child: ChildProcess | undefined;
  let closed: Promise<void> = Promise.resolve();
  let exited = false;
  let out = "";

  const waitFor = async (what: string, done: () => boolean, seconds = 30) => {
    const deadline = performance.now() + seconds * 1000;
    while (!done()) {
      if (exited || performance.now() > deadline) {
        const why = exited ? "serve exited" : `${seconds}s passed`;
        throw new Error(`${why} without ${what}\noutput:\n${out}`);
      }
      await new Promise((next) => setTimeout(next, 50));
    }
  };

  try {
    await work({
      port,
      db,
      output: () => out,
      reports: () =>
        out
          .split("\n")
          .filter(
            (line) =>
              /sessions/i.test(line) &&
              /deliveries/i.test(line) &&
              /job[_ ]logs/i.test(line),
          ),
      waitFor,
      start: () => {
        child = spawn(
          runtimeExecPath(),
          [
            "--import",
            pathToFileURL(join(dir, "clock.mjs")).href,
            // No --password: it signs everyone out, the live session too.
            ...runtimeRunArgs("main.ts", ["serve", `--port=${port}`]),
          ],
          { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
        );
        for (const stream of [child.stdout!, child.stderr!]) {
          stream.setEncoding("utf8").on("data", (chunk) => (out += chunk));
        }
        closed = new Promise((resolve) =>
          child!.on("close", () => {
            exited = true;
            resolve();
          }),
        );
      },
      pass: async (ms) => {
        let ticked = false;
        child!.once("message", () => (ticked = true));
        child!.send({ ms });
        // A day of clock is the slowest step on a slow runner.
        await waitFor("the clock moving", () => ticked, 120);
      },
    });
  } finally {
    // The clock is faked, so a graceful stop could wait on it for ever.
    child?.kill("SIGKILL");
    await closed;
    db.close();
    await remove(dir, { recursive: true }).catch(() => {});
  }
}

function addSession(db: DatabaseSync, hash: string, expiresAt: string) {
  db.prepare(
    `INSERT INTO sessions (token_hash, username, created_at, expires_at, last_seen_at)
     VALUES (?, 'admin', ?, ?, ?)`,
  ).run(hash, ago(400 * DAY), expiresAt, ago(400 * DAY));
}

function addDelivery(db: DatabaseSync, id: string, age: number) {
  db.prepare(
    `INSERT INTO deliveries (delivery_id, event, received_at, outcome)
     VALUES (?, 'ping', ?, 'skipped')`,
  ).run(id, ago(age));
}

/** A job of this age with `lines` log lines of the same age. */
function addJob(
  db: DatabaseSync,
  id: string,
  status: "done" | "failed" | "canceled" | "running",
  age: number,
  lines: number,
) {
  const at = ago(age);
  db.prepare(
    `INSERT INTO jobs (id, type, repo, status, args, created_at, started_at, finished_at)
     VALUES (?, 'review', 'acme/widgets', ?, '{}', ?, ?, ?)`,
  ).run(id, status, at, at, status === "running" ? null : at);
  for (let seq = 1; seq <= lines; seq++) {
    db.prepare(
      `INSERT INTO job_logs (job_id, seq, at, level, message)
       VALUES (?, ?, ?, 'info', 'line')`,
    ).run(id, seq, at);
  }
}

function column(db: DatabaseSync, sql: string): string[] {
  return db
    .prepare(sql)
    .all()
    .map((row) => String(Object.values(row)[0]));
}

const sessions = (db: DatabaseSync) =>
  column(db, "SELECT token_hash FROM sessions ORDER BY 1");
const deliveries = (db: DatabaseSync) =>
  column(db, "SELECT delivery_id FROM deliveries ORDER BY 1");
const loggedJobs = (db: DatabaseSync) =>
  column(db, "SELECT DISTINCT job_id FROM job_logs ORDER BY 1");

/** "5 job_logs", "5 old deliveries", "sessions: 2" or "sessions=2". */
function assertCount(line: string, table: string, count: number) {
  const pattern = new RegExp(
    `\\b${count} (?:[a-z]+ )?${table}|${table}(?: rows)?\\W{1,4}${count}\\b`,
    "i",
  );
  assert.match(line, pattern, `want ${count} for ${table} in: ${line}`);
}

test("serve cleans old rows at start, names the counts and keeps the rest", async () => {
  await withServe(async (serve) => {
    const { db } = serve;
    addSession(db, "expired-long-ago", ago(30 * DAY));
    addSession(db, "expired-just-now", ago(60_000));
    addSession(db, "live", ago(-10 * DAY));
    addDelivery(db, "d-31-days", 31 * DAY);
    addDelivery(db, "d-45-days", 45 * DAY);
    addDelivery(db, "d-400-days", 400 * DAY);
    addDelivery(db, "d-29-days", 29 * DAY);
    addJob(db, "done-91", "done", 91 * DAY, 2);
    addJob(db, "failed-91", "failed", 91 * DAY, 2);
    addJob(db, "canceled-200", "canceled", 200 * DAY, 1);
    addJob(db, "done-89", "done", 89 * DAY, 2);
    db.prepare(
      `INSERT INTO reviews (id, repo, pr_number, job_id, head_sha, base_sha, scope, model, status, created_at)
       VALUES ('old-review', 'acme/widgets', 1, 'done-91', 'h', 'b', 'whole-pr', 'm', 'done', ?)`,
    ).run(ago(400 * DAY));
    db.exec(
      `INSERT INTO findings (id, review_id, severity, title, body_md)
       VALUES ('old-finding', 'old-review', 'minor', 't', 'b')`,
    );

    serve.start();
    await serve.waitFor(
      "a cleanup line naming the three tables",
      () => serve.reports().length > 0 && serve.output().includes("listening"),
    );

    assert.deepEqual(sessions(db), ["live"]);
    assert.deepEqual(deliveries(db), ["d-29-days"]);
    assert.deepEqual(loggedJobs(db), ["done-89"]);
    assert.deepEqual(column(db, "SELECT id FROM jobs ORDER BY 1"), [
      "canceled-200",
      "done-89",
      "done-91",
      "failed-91",
    ]);
    assert.deepEqual(column(db, "SELECT id FROM reviews"), ["old-review"]);
    assert.deepEqual(column(db, "SELECT id FROM findings"), ["old-finding"]);

    const line = serve.reports()[0]!;
    assertCount(line, "sessions", 2);
    assertCount(line, "deliveries", 3);
    assertCount(line, "job[_ ]logs", 5);

    const body = "{}";
    const signature = await hmacSha256Hex(
      SECRET,
      new TextEncoder().encode(body),
    );
    const again = await fetch(`http://localhost:${serve.port}/github/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "d-29-days",
        "x-hub-signature-256": `sha256=${signature}`,
      },
      body,
    });
    assert.deepEqual(await again.json(), { outcome: "duplicate" });
  });
});

test("serve cleans again 24 hours after it started", async () => {
  await withServe(async (serve) => {
    const { db } = serve;
    serve.start();
    await serve.waitFor(
      "the cleanup line of the start",
      () => serve.reports().length > 0 && serve.output().includes("listening"),
    );

    // Ages are chosen for the run a day from now.
    addSession(db, "expired", ago(7 * DAY));
    addSession(db, "live", ago(-10 * DAY));
    addDelivery(db, "d-old", 40 * DAY);
    addDelivery(db, "d-recent", DAY);
    addJob(db, "done-old", "done", 92 * DAY, 2);
    addJob(db, "done-recent", "done", 87 * DAY, 2);
    addJob(db, "running-old", "running", 400 * DAY, 2);

    await serve.pass(23 * HOUR);
    assert.equal(serve.reports().length, 1, serve.output());
    assert.deepEqual(sessions(db), ["expired", "live"]);

    await serve.pass(HOUR + 60_000);
    await serve.waitFor(
      "a second cleanup line",
      () => serve.reports().length > 1,
    );
    assert.deepEqual(sessions(db), ["live"]);
    assert.deepEqual(deliveries(db), ["d-recent"]);
    assert.deepEqual(loggedJobs(db), ["done-recent", "running-old"]);
  });
});

test("a database error during cleanup is logged and serve goes on", async () => {
  await withServe(async (serve) => {
    const { db } = serve;
    addDelivery(db, "d-old", 40 * DAY);
    db.exec(
      `CREATE TRIGGER block_cleanup BEFORE DELETE ON deliveries
       BEGIN SELECT RAISE(ABORT, 'cleanup blocked by test')\x3b END`,
    );

    serve.start();
    await serve.waitFor(
      "the database error in its output",
      () =>
        serve.output().includes("cleanup blocked by test") &&
        serve.output().includes("listening"),
    );
    const page = await fetch(`http://localhost:${serve.port}/login`);
    assert.equal(page.status, 200);

    // The next run is still scheduled.
    db.exec("DROP TRIGGER block_cleanup");
    await serve.pass(24 * HOUR + 60_000);
    await serve.waitFor(
      "the old delivery being deleted by the next run",
      () => deliveries(db).length === 0,
    );
  });
});
