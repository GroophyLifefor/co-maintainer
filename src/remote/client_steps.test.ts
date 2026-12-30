/** The order of requests and the endings of `review --remote`, pinned end to
 * end: the real CLI against a fake server over TLS. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeRemote, writeCaCert } from "../testing/fake_remote.ts";
import type { FakeRemote } from "../testing/fake_remote.ts";
import {
  Command,
  runtimeExecPath,
  runtimeRunArgs,
} from "../testing/runtime.ts";
import {
  commandOutput,
  envToObject,
  makeTempDir,
  mkdir,
  remove,
  writeTextFile,
} from "../util/runtime.ts";

const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

type CliRun = {
  sync: unknown[];
  extraArgs?: string[];
  handshake?: Record<string, unknown>;
  /** File flags: each text is written to a file and passed by its flag. */
  files?: Record<string, string>;
  /** Adds a second checkout, one commit ahead, and passes it as `--with`. */
  companion?: boolean;
  syncRefusal?: { status: number; code: string; message: string };
  /** Each read of the CLI's clock is this much later than the one before. */
  clockStepMs?: number;
};

/** A checkout of `repo`, one commit ahead of its `origin/main`. */
async function checkout(
  dir: string,
  repo: string,
  file: string,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const git = async (...args: string[]): Promise<void> => {
    const result = await new Command("git", {
      args,
      cwd: dir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.ok(result.success, `git ${args.join(" ")}`);
  };
  await git("init");
  await git("config", "user.email", "t@t");
  await git("config", "user.name", "t");
  await writeTextFile(`${dir}/${file}`, "export {}\n");
  await git("add", file);
  await git("commit", "-m", "init");
  await git("branch", "-M", "main");
  await git("remote", "add", "origin", `https://github.com/${repo}.git`);
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  await writeTextFile(`${dir}/${file}`, "export const y = 1\n");
  await git("commit", "-am", "change");
  return dir;
}

async function runCli(
  {
    sync,
    extraArgs = [],
    handshake,
    files = {},
    companion,
    syncRefusal,
    clockStepMs,
  }: CliRun,
  check: (run: {
    code: number | null;
    stdout: string;
    stderr: string;
    remote: FakeRemote;
  }) => void,
): Promise<void> {
  const remote = await startFakeRemote({
    repo: "e2e-exit/remote",
    sync,
    handshake,
    syncRefusal,
  });
  try {
    const root = await makeTempDir({ prefix: "cm-remote-steps-" });
    try {
      const ca = await writeCaCert(root);
      const configPath = `${root}/config.json`;
      await writeTextFile(
        configPath,
        JSON.stringify({
          auth: "gh",
          ai: "openrouter",
          token: "fake-key",
          lowModel: "fake/model",
          highModel: "fake/model",
          remoteByok: "byok-test-key",
        }),
      );
      const worktree = await checkout(
        `${root}/worktree`,
        "e2e-exit/remote",
        "x.ts",
      );
      if (companion) {
        const docs = await checkout(`${root}/docs`, "e2e-exit/docs", "api.md");
        extraArgs = [...extraArgs, `--with=${docs}`];
      }

      for (const [flag, text] of Object.entries(files)) {
        await writeTextFile(`${root}/${flag}.md`, text);
        extraArgs = [...extraArgs, `--${flag}=${root}/${flag}.md`];
      }

      let preload: Record<string, string> = {};
      if (clockStepMs) {
        await writeTextFile(
          `${root}/clock.mjs`,
          "const real = Date.now;\nlet reads = 0;\n" +
            `Date.now = () => real() + reads++ * ${clockStepMs};\n`,
        );
        // A Windows path is no module specifier: `--import` takes a file URL.
        const clock = pathToFileURL(`${root}/clock.mjs`).href;
        preload = { NODE_OPTIONS: `--import=${clock}` };
      }

      const result = await commandOutput(runtimeExecPath(), {
        args: runtimeRunArgs(`${projectRoot}/main.ts`, [
          "review",
          "--remote",
          `--remote-host=${remote.url}`,
          "--remote-token=cmr_inline",
          "--json",
          "--disable-codegraph",
          ...extraArgs,
        ]),
        cwd: worktree,
        env: {
          ...envToObject(),
          CM_CONFIG_PATH: configPath,
          CM_REPOS_DIR: `${root}/repos`,
          NODE_EXTRA_CA_CERTS: ca,
          // No GitHub is reachable, so the companion counts as private.
          CM_GH_BIN: "false",
          CM_REMOTE_BYOK: "byok-test-key",
          ...preload,
        },
        stdout: "piped",
        stderr: "piped",
      });
      check({
        code: result.code,
        stdout: new TextDecoder().decode(result.stdout),
        stderr: new TextDecoder().decode(result.stderr),
        remote,
      });
    } finally {
      await remove(root, { recursive: true });
    }
  } finally {
    await remote.close();
  }
}

const running = {
  schemaVersion: 1,
  status: "running",
  logs: [{ seq: 4, message: "server: reading" }],
  result: null,
  abort: null,
};

const done = {
  ...running,
  status: "done",
  logs: [],
  result: { findings: [], summary: {} },
};

function toolCalls(count: number, first = 0) {
  return {
    ...running,
    toolCalls: Array.from({ length: count }, (_, i) => ({
      callId: `call-${first + i}`,
      name: "no-such-tool",
      arguments: {},
    })),
  };
}

function syncBodies(remote: FakeRemote) {
  return remote.requests
    .filter((r) => r.path.endsWith("/sync"))
    .map(
      (r) =>
        r.body as { afterLogSeq: number; toolResults: { callId: string }[] },
    );
}

test("review --remote: tool calls are answered in order in the next sync, then the result is printed", async () => {
  await runCli(
    { sync: [toolCalls(3), done] },
    ({ code, stdout, stderr, remote }) => {
      assert.equal(code, 0, stderr);
      assert.equal(JSON.parse(stdout).ok, true);
      assert.deepEqual(
        remote.requests.map((r) => r.path),
        [
          "/api/remote/handshake",
          "/api/remote/reviews",
          "/api/remote/reviews/job_1/sync",
          "/api/remote/reviews/job_1/sync",
        ],
      );
      const [first, second] = syncBodies(remote);
      assert.equal(first!.afterLogSeq, 0);
      assert.deepEqual(first!.toolResults, []);
      assert.equal(second!.afterLogSeq, 4);
      assert.deepEqual(
        second!.toolResults.map((r) => r.callId),
        ["call-0", "call-1", "call-2"],
      );
    },
  );
});

test("review --remote: a superseded run exits 0 with the server's message", async () => {
  await runCli(
    {
      sync: [
        {
          ...running,
          status: "canceled",
          abort: { reason: "superseded", message: "A newer run took over." },
        },
      ],
    },
    ({ code, stdout }) => {
      assert.equal(code, 0);
      assert.equal(
        JSON.parse(stdout).message,
        "A newer run took over. Its result will be on the dashboard.",
      );
    },
  );
});

test("review --remote: a failed run exits 3 with the server's reason", async () => {
  await runCli(
    {
      sync: [
        {
          ...running,
          status: "failed",
          abort: { reason: "ai_failed", message: "The model did not answer." },
        },
      ],
    },
    ({ code, stdout, stderr }) => {
      assert.equal(code, 3);
      assert.match(stdout + stderr, /ai_failed/);
      assert.match(stdout + stderr, /The model did not answer\./);
    },
  );
});

test("review --remote: more than 200 tool calls end the run", async () => {
  await runCli(
    { sync: [toolCalls(201)] },
    ({ code, stdout, stderr, remote }) => {
      assert.notEqual(code, 0);
      assert.match(stdout + stderr, /remote_tool_calls_exceeded/);
      assert.equal(syncBodies(remote).length, 1);
    },
  );
});

/** The `error` of a `--json` run that stopped. */
function stopped(stdout: string): { code: string; message: string } {
  const out = JSON.parse(stdout) as {
    ok: boolean;
    error: { code: string; message: string };
  };
  assert.equal(out.ok, false);
  return out.error;
}

test("review --remote: a canceled run that nothing superseded exits 3", async () => {
  await runCli(
    { sync: [{ ...running, status: "canceled" }] },
    ({ code, stdout }) => {
      assert.equal(code, 3);
      assert.equal(stopped(stdout).code, "remote_failed");
      assert.equal(stopped(stdout).message, "Remote review did not complete.");
    },
  );
});

test("review --remote: a refused sync exits 3 with the server's message", async () => {
  await runCli(
    {
      sync: [done],
      syncRefusal: { status: 500, code: "internal", message: "Job lost." },
    },
    ({ code, stdout }) => {
      assert.equal(code, 3);
      assert.equal(stopped(stdout).code, "remote_sync_failed");
      assert.match(stopped(stdout).message, /Job lost\./);
    },
  );
});

test("review --remote: --timeout-minutes ends a run that is still going", async () => {
  await runCli(
    {
      sync: [running],
      extraArgs: ["--timeout-minutes=1"],
      clockStepMs: 120_000,
    },
    ({ code, stdout }) => {
      assert.equal(code, 3);
      assert.equal(stopped(stdout).code, "remote_timeout");
    },
  );
});

for (const [name, handshake, error] of [
  [
    "a server that needs a newer CLI",
    { minClientSchema: 2 },
    "upgrade_required",
  ],
  ["a server that is too old", { schemaVersion: 0 }, "server_too_old"],
] as const) {
  test(`review --remote: ${name} stops before the submit`, async () => {
    await runCli({ sync: [done], handshake }, ({ code, stdout, remote }) => {
      assert.equal(code, 4);
      assert.equal(stopped(stdout).code, error);
      assert.deepEqual(
        remote.requests.map((r) => r.path),
        ["/api/remote/handshake"],
      );
    });
  });
}

/** The submitted body as it was sent, with only the per-run id replaced. */
function submittedBody(remote: FakeRemote): string {
  const sent = remote.requests.find((r) => r.path === "/api/remote/reviews");
  const body = sent!.body as { requestId: string };
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
  return JSON.stringify({ ...body, requestId: "REQUEST_ID" });
}

const patch = "@@ -1 +1 @@\n-export {}\n+export const y = 1\n";
const changed = (path: string) =>
  `{"path":"${path}","previousPath":null,"status":"modified","binary":false,"additions":1,"deletions":1,"patch":${JSON.stringify(patch)}}`;

const EXPECTED_BODY =
  '{"schemaVersion":1,"requestId":"REQUEST_ID","repo":"e2e-exit/remote",' +
  '"branch":"main","toBranch":"main","fresh":true,' +
  '"revision":{"title":"","description":"Export y.","baseLabel":"origin/main",' +
  `"files":[${changed("x.ts")}]},` +
  '"capabilities":{"tools":[{"name":"search-non-code"}]},' +
  '"companions":[{"repo":"e2e-exit/docs","branch":"main",' +
  `"files":[${changed("api.md")}],"private":true}],` +
  '"byok":{"key":"byok-test-key"},"systemPromptAdd":"Be brief.",' +
  '"systemPromptOverride":"Review the export."}';

test("review --remote: the whole submitted body, fields and order", async () => {
  await runCli(
    {
      sync: [done],
      handshake: { features: ["intent", "byok", "companions"] },
      files: {
        "intent-file": "Export y.",
        "system-prompt-file": "Be brief.",
        "system-prompt-override-file": "Review the export.",
      },
      companion: true,
      extraArgs: ["--remote-byok", "--fresh", "--to-branch=main"],
    },
    ({ code, stdout, stderr, remote }) => {
      assert.equal(code, 0, stdout + stderr);
      assert.equal(submittedBody(remote), EXPECTED_BODY);
    },
  );
});
