/** `serve` answers while it is still recovering the jobs a killed process left
 * behind. Each test starts the real `serve` in its own process, over an app.db
 * that already holds unfinished jobs, with a job type of the test's own whose
 * reconciliation lasts until the test lets it end. */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { makeTempDir, remove } from "../../util/runtime.ts";
import { runtimeExecPath } from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SECRET = "serve-recovery-secret";

const sourceUrl = (path: string) =>
  JSON.stringify(pathToFileURL(join(ROOT, "src", path)).href);

/** The program of the server process. It seeds app.db, then runs `serve`.
 * `orphans` are left `running`, oldest first. Those in `gated` reconcile only
 * once the file `release-<id>` exists. With `breakRecovery` the database
 * refuses every change to an orphan, so recovery itself throws. */
function serverProgram(input: {
  dir: string;
  port: number;
  orphans: string[];
  gated: string[];
  breakRecovery?: boolean;
}): string {
  return `
import { existsSync } from "node:fs"
import { closeAppDb, getAppDb, openAppDb } from ${sourceUrl("store/app_db.ts")}
import { claimJob, insertJob } from ${sourceUrl("store/jobs.ts")}
import { activateRepo } from ${sourceUrl("store/repos.ts")}
import { registerHandler } from ${sourceUrl("services/jobs.ts")}
import { runServe } from ${sourceUrl("cli/commands/serve.ts")}

const input = ${JSON.stringify(input)}

await openAppDb()
activateRepo("qa/repo", undefined)
getAppDb()
  .prepare("UPDATE repos SET knowledge_built_at = ? WHERE full_name = ?")
  .run(new Date().toISOString(), "qa/repo")
for (const id of input.orphans) {
  insertJob({ id, type: "qa_recovery", repo: "qa/repo" })
  claimJob(id)
}
if (input.breakRecovery) {
  getAppDb()
    .prepare(
      "CREATE TRIGGER qa_break BEFORE UPDATE ON jobs WHEN old.type = 'qa_recovery' " +
        "BEGIN SELECT RAISE(ABORT, 'qa recovery boom')" + String.fromCharCode(59) + " END",
    )
    .run()
}
await closeAppDb()

registerHandler("qa_recovery", {
  async run(job) {
    console.log("QA run " + job.id)
  },
  async reconcile(job) {
    // In place of the real review handler, so no model or GitHub is called.
    registerHandler("review", {
      async run(review) {
        console.log("QA review run " + review.id)
      },
      async reconcile(review) {
        console.log("QA review reconcile " + review.id)
      },
    })
    console.log("QA reconcile start " + job.id)
    const release = input.dir + "/release-" + job.id
    const limit = Date.now() + 20000
    while (input.gated.includes(job.id) && !existsSync(release) && Date.now() < limit) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    console.log("QA reconcile end " + job.id)
  },
})

await runServe(["--port=" + input.port, "--password=serve-recovery-pass"])
`;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

type Server = {
  url: string;
  output(): string;
  /** How many output lines contain `text`. */
  count(text: string): number;
  waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void>;
  release(id: string): void;
  exited(): boolean;
};

async function withServer(
  options: {
    orphans: string[];
    gated: string[];
    breakRecovery?: boolean;
  },
  fn: (server: Server) => Promise<void>,
): Promise<void> {
  const dir = await makeTempDir({ prefix: "cm-serve-recovery-" });
  const port = await freePort();
  const program = join(dir, "server.mjs");
  writeFileSync(program, serverProgram({ dir, port, ...options }));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ githubWebhookSecret: SECRET }),
  );
  const child = spawn(runtimeExecPath(), [program], {
    cwd: ROOT,
    env: {
      ...process.env,
      CM_CONFIG_PATH: join(dir, "config.json"),
      CM_REPOS_DIR: join(dir, "repos"),
      CM_APP_DB: join(dir, "app.db"),
      CM_CLONES_DIR: join(dir, "clones"),
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_CACHE_HOME: join(dir, "cache"),
      XDG_DATA_HOME: join(dir, "data"),
      CM_LOGIN_HINT: undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (out += chunk));
  let exited = false;
  const closed = new Promise<void>((resolve) =>
    child.on("close", () => {
      exited = true;
      resolve();
    }),
  );
  const server: Server = {
    url: `http://127.0.0.1:${port}`,
    output: () => out,
    count: (text) =>
      out.split("\n").filter((line) => line.includes(text)).length,
    async waitFor(what, done) {
      const limit = Date.now() + 10_000;
      while (!(await done())) {
        if (exited) throw new Error(`serve exited, no ${what}:\n${out}`);
        if (Date.now() > limit) throw new Error(`no ${what} in 10s:\n${out}`);
        await sleep(25);
      }
    },
    release: (id) => writeFileSync(join(dir, `release-${id}`), ""),
    exited: () => exited,
  };
  try {
    await fn(server);
  } finally {
    child.kill("SIGKILL");
    await closed;
    await remove(dir, { recursive: true }).catch(() => {});
  }
}

type Health = { ok: boolean; queue: { queued: number; running: number } };

async function health(server: Server): Promise<Health | undefined> {
  try {
    const response = await fetch(`${server.url}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return response.ok ? ((await response.json()) as Health) : undefined;
  } catch {
    return undefined;
  }
}

async function deliverPullRequest(server: Server): Promise<Response> {
  const body = JSON.stringify({
    action: "opened",
    repository: { full_name: "qa/repo" },
    pull_request: {
      number: 8,
      draft: false,
      additions: 3,
      deletions: 1,
      changed_files: 1,
      author_association: "OWNER",
      user: { login: "qa", type: "User" },
      head: { sha: "a".repeat(40), repo: { full_name: "qa/repo" } },
      base: { ref: "main" },
    },
  });
  const signature = createHmac("sha256", SECRET).update(body).digest("hex");
  return await fetch(`${server.url}/github/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": `sha256=${signature}`,
      "x-github-delivery": "serve-recovery-delivery",
      "x-github-event": "pull_request",
    },
    body,
    signal: AbortSignal.timeout(2000),
  });
}

/** Waits until the health endpoint answers, which it must do while the
 * reconciliation of `id` is still held. */
async function healthyDuringRecovery(
  server: Server,
  id: string,
): Promise<void> {
  await server.waitFor(
    "start of the reconciliation",
    () => server.count(`QA reconcile start ${id}`) > 0,
  );
  await server.waitFor(
    "health answer during recovery",
    async () => (await health(server)) !== undefined,
  );
  if (server.count(`QA reconcile end ${id}`) > 0) {
    throw new Error(
      `the server answered only after recovery:\n${server.output()}`,
    );
  }
}

test("serve answers its health endpoint before a slow recovery ends", async () => {
  await withServer({ orphans: ["slow"], gated: ["slow"] }, async (server) => {
    await healthyDuringRecovery(server, "slow");
    server.release("slow");
    await server.waitFor(
      "recovery result line",
      () => server.count("recovered 1 orphaned job(s) from a previous run") > 0,
    );
  });
});

test("a webhook during recovery is answered and its job runs once, and no job under recovery is started", async () => {
  await withServer(
    { orphans: ["first", "second"], gated: ["first", "second"] },
    async (server) => {
      // Recovery takes one job at a time, in an order it chooses.
      await server.waitFor(
        "start of a reconciliation",
        () => server.count("QA reconcile start") > 0,
      );
      const held =
        server.count("QA reconcile start first") > 0 ? "first" : "second";
      const other = held === "first" ? "second" : "first";
      await healthyDuringRecovery(server, held);

      const response = await deliverPullRequest(server);
      const answer = (await response.json()) as {
        outcome?: string;
        jobId?: string;
      };
      if (
        response.status !== 200 ||
        answer.outcome !== "enqueued" ||
        !answer.jobId
      ) {
        throw new Error(
          `webhook answer: ${response.status} ${JSON.stringify(answer)}`,
        );
      }
      // Longer than two passes of the worker loop.
      await sleep(2500);
      server.release(held);
      await server.waitFor(
        "second reconciliation",
        () => server.count(`QA reconcile start ${other}`) > 0,
      );
      await sleep(1500);
      server.release(other);

      await server.waitFor("an empty queue", async () => {
        const state = await health(server);
        return state?.queue.queued === 0 && state.queue.running === 0;
      });
      await sleep(1500);

      const runs = server.count(`QA review run ${answer.jobId}`);
      if (runs !== 1) {
        throw new Error(
          `the webhook job ran ${runs} times:\n${server.output()}`,
        );
      }
      if (server.count("QA review reconcile") !== 0) {
        throw new Error(
          `recovery took the webhook's new job:\n${server.output()}`,
        );
      }
      for (const id of ["first", "second"]) {
        if (server.count(`QA run ${id}`) !== 0) {
          throw new Error(
            `the worker loop started ${id} too:\n${server.output()}`,
          );
        }
        if (server.count(`QA reconcile start ${id}`) !== 1) {
          throw new Error(
            `${id} was not reconciled exactly once:\n${server.output()}`,
          );
        }
      }
    },
  );
});

test("a recovery that throws is logged and the server keeps serving", async () => {
  await withServer(
    { orphans: ["broken"], gated: [], breakRecovery: true },
    async (server) => {
      await server.waitFor(
        "error line",
        () => server.count("qa recovery boom") > 0,
      );
      await server.waitFor(
        "health answer",
        async () => (await health(server)) !== undefined,
      );
      await sleep(1500);
      if (server.exited() || !(await health(server))) {
        throw new Error(`serve stopped after the error:\n${server.output()}`);
      }
    },
  );
});
