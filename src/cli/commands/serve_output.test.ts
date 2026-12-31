/** What `serve` prints and how it exits, start to stop, from the real command
 * in its own process. The lines and their order are the order of the steps. */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { makeTempDir, remove } from "../../util/runtime.ts";
import { runtimeExecPath } from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

const ROOT = join(import.meta.dirname, "..", "..", "..");

async function listenOnFreePort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, port };
}

async function freePort(): Promise<number> {
  const { server, port } = await listenOnFreePort();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

type Run = { code: number | null; out: string[]; err: string; db: string };

/** Runs `serve` to its end. A server that comes up is stopped with SIGTERM
 * once it has printed its webhook URL. */
async function serve(
  args: string[],
  config: Record<string, unknown> = {},
  env: Record<string, string> = {},
): Promise<Run> {
  const dir = await makeTempDir({ prefix: "cm-serve-output-" });
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const db = join(dir, "app.db");
    const child = spawn(
      runtimeExecPath(),
      [join(ROOT, "main.ts"), "serve", ...args],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          CM_CONFIG_PATH: join(dir, "config.json"),
          CM_REPOS_DIR: join(dir, "repos"),
          CM_APP_DB: db,
          CM_CLONES_DIR: join(dir, "clones"),
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_CACHE_HOME: join(dir, "cache"),
          XDG_DATA_HOME: join(dir, "data"),
          CM_WEBHOOK_URL: undefined,
          CM_TRUST_PROXY: undefined,
          CM_INJECT_500: undefined,
          CM_DEBUG: undefined,
          CM_LOGIN_HINT: undefined,
          CM_GITHUB_API_URL: undefined,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    let stopped = false;
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
      if (!stopped && /\[serve\] webhook URL: .*\n/.test(out)) {
        stopped = true;
        // The handlers are set just after that line.
        setTimeout(() => child.kill("SIGTERM"), 300);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
    const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const code = await new Promise<number | null>((resolve) =>
      child.on("close", resolve),
    );
    clearTimeout(limit);
    return { code, out: out.split("\n").filter(Boolean), err, db };
  } finally {
    await remove(dir, { recursive: true });
  }
}

const WARNING =
  process.platform === "linux"
    ? []
    : [
        `[serve] warning: running on ${process.platform}. Linux (WSL included) is the recommended platform for serve. See https://co-maintainer.com/docs/troubleshooting.html`,
      ];
const NO_APP =
  "[serve] GitHub App is not configured yet. Add it in the dashboard settings or with co-maintainer set.";

// SIGTERM sent by another process runs no handler on Windows.
const skip = process.platform === "win32";

test(
  "a first start prints each step in order and shuts down cleanly",
  {
    skip,
  },
  async () => {
    const port = await freePort();
    const run = await serve([`--port=${port}`]);
    const out = run.out.map((line) =>
      line.replace(/(dashboard password: )[0-9a-f]{24}$/, "$1<generated>"),
    );
    deepStrictEqual(out, [
      NO_APP,
      `[serve] app.db ready at ${run.db}`,
      "[serve] dashboard password: <generated>",
      ...WARNING,
      "[serve] cleanup deleted rows: sessions=0 deliveries=0 job_logs=0",
      `[serve] listening on http://localhost:${port}`,
      `[serve] dashboard at http://localhost:${port}/`,
      `[serve] finish setup at http://localhost:${port}/setup (0/4 done)`,
      `[serve] webhook URL: http://localhost:${port}/github/webhook`,
      "[serve] received SIGTERM, stopping new requests and closing app.db",
      "[serve] shut down cleanly",
    ]);
    deepStrictEqual(run.code, 0);
  },
);

test(
  "every notice keeps its place among the start lines",
  {
    skip,
  },
  async () => {
    const port = await freePort();
    const run = await serve(
      [
        `--port=${port}`,
        "--enable-auth=github",
        "--trust-proxy",
        "--inject-500",
        "--debug",
        "--webhook-url=https://hooks.example.com/github/webhook",
      ],
      {
        githubAppPrivateKeyPath: "/nonexistent/app.pem",
        githubOAuthClientId: "id",
        githubOAuthClientSecret: "secret",
        githubOAuthAllowedUser: "octocat",
        dashboardPasswordHash: "stored",
      },
    );
    deepStrictEqual(run.out, [
      NO_APP,
      "[serve] warning: the GitHub App private key file listed in config.json cannot be read (/nonexistent/app.pem). The App will not work until it is restored or replaced.",
      `[serve] app.db ready at ${run.db}`,
      "[serve] dashboard password is stored in config.json, change it in Settings",
      ...WARNING,
      "[serve] GitHub sign-in enabled for octocat",
      "[serve] trusting x-forwarded-for and x-forwarded-proto from a reverse proxy",
      "[serve] --inject-500 is on. Mutating /api requests return 500.",
      "[serve] --debug is on. The /__ui component gallery is available.",
      "[serve] cleanup deleted rows: sessions=0 deliveries=0 job_logs=0",
      `[serve] listening on http://localhost:${port}`,
      `[serve] dashboard at http://localhost:${port}/`,
      `[serve] finish setup at http://localhost:${port}/setup (0/4 done)`,
      "[serve] webhook URL: https://hooks.example.com/github/webhook",
      "[serve] received SIGTERM, stopping new requests and closing app.db",
      "[serve] shut down cleanly",
    ]);
    deepStrictEqual(run.code, 0);
  },
);

test("a refused start exits 2 with its error, after the lines before it", async () => {
  const port = await freePort();
  const cases: {
    args: string[];
    env?: Record<string, string>;
    error: string;
    out: (db: string) => string[];
  }[] = [
    { args: [], error: "--port is required", out: () => [] },
    {
      args: ["--port=0"],
      error: "--port must be an integer between 1 and 65535",
      out: () => [],
    },
    {
      args: [`--port=${port}`, "--enable-auth=github"],
      error: "GitHub sign-in requires OAuth credentials",
      out: () => [NO_APP],
    },
    {
      args: [`--port=${port}`],
      env: { CM_GITHUB_API_URL: "https://github.example.com/api/v3" },
      error: "needs an Enterprise license",
      out: (db) => [NO_APP, `[serve] app.db ready at ${db}`],
    },
    {
      args: [`--port=${port}`, "--password=x"],
      error: "--password: ",
      out: (db) => [NO_APP, `[serve] app.db ready at ${db}`],
    },
  ];
  for (const { args, env, error, out } of cases) {
    const run = await serve(args, {}, env);
    deepStrictEqual(run.out, out(run.db), args.join(" "));
    deepStrictEqual([run.code, run.err.includes(error)], [2, true], run.err);
  }
});

test("a busy port is refused before anything claims to listen", async () => {
  const { server, port } = await listenOnFreePort();
  try {
    const run = await serve([`--port=${port}`, "--password=serve-output-pass"]);
    deepStrictEqual(run.out, [
      NO_APP,
      `[serve] app.db ready at ${run.db}`,
      "[serve] dashboard password is stored in config.json, change it in Settings",
      ...WARNING,
    ]);
    deepStrictEqual(run.code, 2);
    deepStrictEqual(
      run.err.includes(`port ${port} is already in use`),
      true,
      run.err,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
