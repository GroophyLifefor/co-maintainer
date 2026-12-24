/** A GitHub address other than api.github.com needs an Enterprise license:
 * `serve` and a CLI command that talks to GitHub refuse to start without one.
 *
 * Each run is the real process in a sandbox of its own. A preload keeps it on
 * this machine (only the fake GitHub on 127.0.0.1 can be reached) and, for the
 * license cases, makes the build trust a throwaway key. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { bindLicense, readInstallId } from "../../ee/license/bind.ts";
import { makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile, setEnvFor } from "../testing/locations.ts";
import { runtimeExecPath } from "../testing/runtime.ts";
import { commandSpawn, makeTempDir, remove } from "../util/runtime.ts";

isolateTestFile();

const ROOT = join(import.meta.dirname, "..", "..");
const MESSAGE =
  "A GitHub address other than api.github.com needs an Enterprise license.";
const signer = makeTestSigner();

const PRELOAD = `data:text/javascript,${encodeURIComponent(`
import { LICENSE_KEYS } from ${JSON.stringify(
  pathToFileURL(join(ROOT, "ee", "license", "keys.ts")).href,
)}
Object.assign(LICENSE_KEYS, ${JSON.stringify(signer.keys)})
const real = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname !== "127.0.0.1") {
    return Promise.reject(new Error("blocked in tests: " + url.host))
  }
  return real(input, init)
}
`)}`;

type License = "none" | "active" | "ended";

async function sandbox(license: License) {
  const dir = await makeTempDir({ prefix: "cm-api-license-" });
  const appDb = join(dir, "app.db");
  if (license !== "none") {
    const restore = setEnvFor({ CM_APP_DB: appDb });
    try {
      await openAppDb();
      const bound = bindLicense(
        getAppDb(),
        signer.sign({
          install_id: readInstallId(getAppDb()),
          issued_at: "2020-01-01T00:00:00Z",
          not_before: "2020-01-01T00:00:00Z",
          expires_at:
            license === "active"
              ? "2099-01-01T00:00:00Z"
              : "2021-01-01T00:00:00Z",
        }),
        Date.now(),
        signer.keys,
      );
      assert.ok(
        bound.ok,
        `the test license did not load: ${JSON.stringify(bound)}`,
      );
      await closeAppDb();
    } finally {
      restore();
    }
  }
  const requests: string[] = [];
  const github: Server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(404, { "content-type": "application/json" });
    response.end('{"message":"Not Found"}');
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  const address = github.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    requests,
    env: {
      ...process.env,
      CM_CONFIG_PATH: join(dir, "config.json"),
      CM_REPOS_DIR: join(dir, "repos"),
      CM_APP_DB: appDb,
      CM_CLONES_DIR: join(dir, "clones"),
      CM_GITHUB_API_URL: `http://127.0.0.1:${port}`,
      GITHUB_TOKEN: "test-token",
      CM_LOGIN_HINT: undefined,
    },
    async done() {
      github.closeAllConnections();
      github.close();
      await remove(dir, { recursive: true }).catch(() => {});
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Runs the CLI until it exits. `serve` does not exit by itself when it
 * starts, so it is stopped once it answers, or after 30 seconds. */
async function cli(args: string[], env: Record<string, string | undefined>) {
  const child = commandSpawn(runtimeExecPath(), {
    args: ["--import", PRELOAD, "main.ts", ...args],
    cwd: ROOT,
    env,
    stdout: "piped",
    stderr: "piped",
  });
  let exited = false;
  const finished = child.output().finally(() => {
    exited = true;
  });
  const port = args.find((arg) => arg.startsWith("--port="))?.slice(7);
  let listening = false;
  const deadline = Date.now() + 30_000;
  while (!exited && !listening && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (port) {
      listening = await fetch(`http://127.0.0.1:${port}/login`).then(
        () => true,
        () => false,
      );
    }
  }
  const stopped = !exited;
  if (stopped) child.kill("SIGTERM");
  const result = await finished;
  return {
    success: result.success,
    stopped,
    listening,
    text:
      new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr),
  };
}

async function serveArgs(): Promise<string[]> {
  return ["serve", `--port=${await freePort()}`, "--password=api-url-pass"];
}

const PROBE = ["probe", "acme/widgets", "--auth=pat"];

for (const license of ["none", "ended"] as const) {
  const label = license === "none" ? "no license" : "an ended license";

  test(`serve refuses another GitHub address with ${label}`, async () => {
    const box = await sandbox(license);
    try {
      const run = await cli(await serveArgs(), box.env);
      assert.ok(run.text.includes(MESSAGE), `no refusal:\n${run.text}`);
      assert.ok(!run.listening && !run.stopped, `serve started:\n${run.text}`);
      assert.ok(!run.success, `serve exited 0:\n${run.text}`);
      assert.deepEqual(box.requests, []);
    } finally {
      await box.done();
    }
  });

  test(`a CLI command refuses another GitHub address with ${label}`, async () => {
    const box = await sandbox(license);
    try {
      const run = await cli(PROBE, box.env);
      assert.ok(run.text.includes(MESSAGE), `no refusal:\n${run.text}`);
      assert.ok(!run.success, `probe exited 0:\n${run.text}`);
      assert.deepEqual(box.requests, []);
    } finally {
      await box.done();
    }
  });
}

test("with an Enterprise license serve starts and the CLI calls the configured address", async () => {
  const box = await sandbox("active");
  try {
    const serve = await cli(await serveArgs(), box.env);
    assert.ok(serve.listening, `serve did not start:\n${serve.text}`);
    assert.ok(!serve.text.includes(MESSAGE), serve.text);
    const probe = await cli(PROBE, box.env);
    assert.ok(!probe.text.includes(MESSAGE), probe.text);
    assert.ok(
      box.requests.some((line) => line.includes("/repos/acme/widgets")),
      `the fake GitHub was not asked:\n${probe.text}`,
    );
  } finally {
    await box.done();
  }
});
