/** What `runLocalReview` does across its steps: the order of its progress
 * lines, and the dashboard record of a review that fails or is stopped after
 * the model was already paid. Real child processes against a fake model. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import {
  createLocalReviewSandbox,
  type LocalReviewSandbox,
} from "../testing/local_review_sandbox.ts";
import { runtimeExecPath } from "../testing/runtime.ts";

type Row = { status: string; tokens_in: number; error: string | null };

function dashboardRows(path: string): Row[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT reviews.status, reviews.tokens_in, jobs.error
         FROM reviews JOIN jobs ON jobs.id = reviews.job_id`,
      )
      .all()
      .map((row) => ({ ...row })) as Row[];
  } finally {
    db.close();
  }
}

type Server = Awaited<ReturnType<typeof startFakeOpenRouter>>;

function startReview(sandbox: LocalReviewSandbox, server: Server) {
  const child = spawn(runtimeExecPath(), sandbox.reviewArgs(["--json"]), {
    cwd: sandbox.worktree,
    env: {
      ...sandbox.env(server.url),
      CM_APP_DB: `${sandbox.home}/app.db`,
    } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (output.stdout += chunk));
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk));
  const exited = new Promise<number | null>((resolve) =>
    child.on("close", (code) => resolve(code)),
  );
  return { child, output, exited };
}

async function withReview(
  server: Promise<Server>,
  fn: (sandbox: LocalReviewSandbox, server: Server) => Promise<void>,
): Promise<void> {
  const fake = await server;
  let sandbox: LocalReviewSandbox | undefined;
  try {
    sandbox = await createLocalReviewSandbox();
    await fn(sandbox, fake);
  } finally {
    try {
      await fake.close();
    } finally {
      await sandbox?.cleanup();
    }
  }
}

test("a local review reports its steps in order and records one finished review", async () => {
  await withReview(startFakeOpenRouter("success"), async (sandbox, server) => {
    const run = startReview(sandbox, server);
    assert.equal(await run.exited, 0, run.output.stderr);
    const steps = run.output.stderr
      .split("\n")
      .filter((line) => line.startsWith("[review]"))
      .map((line) => line.split(" · ")[0]);
    assert.deepEqual(steps, [
      "[review] models",
      "[review] diff prepared",
      "[review] AI request",
    ]);
    assert.equal(JSON.parse(run.output.stdout).ok, true);
    assert.equal(server.requests.length, 1);
    assert.deepEqual(dashboardRows(`${sandbox.home}/app.db`), [
      { status: "done", tokens_in: 10, error: null },
    ]);
  });
});

test("a local review that fails after a paid call records what it spent", async () => {
  const server = startFakeOpenRouter("flaky-json", { flakyJsonFailures: 99 });
  await withReview(server, async (sandbox, fake) => {
    const run = startReview(sandbox, fake);
    assert.notEqual(await run.exited, 0, run.output.stdout);
    const rows = dashboardRows(`${sandbox.home}/app.db`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "failed");
    assert.equal(rows[0]!.tokens_in, 10 * fake.requests.length);
    assert.ok(rows[0]!.error);
  });
});

test(
  "a local review stopped after a paid call records what it spent",
  { skip: process.platform === "win32" && "POSIX signals only" },
  async () => {
    // The first answer is paid and unusable, so the review asks again and
    // Ctrl-C arrives while that second call is in flight.
    const server = startFakeOpenRouter("flaky-json", { chatDelayMs: 1500 });
    await withReview(server, async (sandbox, fake) => {
      const run = startReview(sandbox, fake);
      const deadline = Date.now() + 30_000;
      while (fake.requests.length < 2) {
        if (run.child.exitCode !== null || Date.now() > deadline) {
          run.child.kill("SIGKILL");
          await run.exited;
          assert.fail(`no second model call\n${run.output.stderr}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      run.child.kill("SIGINT");
      assert.equal(await run.exited, 3, run.output.stderr);
      assert.deepEqual(dashboardRows(`${sandbox.home}/app.db`), [
        { status: "failed", tokens_in: 10, error: "stopped" },
      ]);
    });
  },
);
