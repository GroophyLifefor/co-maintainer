/** The order of requests and the endings of `review --remote`, pinned end to
 * end: the real CLI against a fake server over TLS. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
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

async function runCli(
  sync: unknown[],
  check: (run: {
    code: number | null;
    stdout: string;
    stderr: string;
    remote: FakeRemote;
  }) => void,
): Promise<void> {
  const remote = await startFakeRemote({ repo: "e2e-exit/remote", sync });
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
        }),
      );
      const worktree = `${root}/worktree`;
      await mkdir(worktree, { recursive: true });
      const git = async (...args: string[]): Promise<void> => {
        const result = await new Command("git", {
          args,
          cwd: worktree,
          stdout: "piped",
          stderr: "piped",
        }).output();
        assert.ok(result.success, `git ${args.join(" ")}`);
      };
      await git("init");
      await git("config", "user.email", "t@t");
      await git("config", "user.name", "t");
      await writeTextFile(`${worktree}/x.ts`, "export {}\n");
      await git("add", "x.ts");
      await git("commit", "-m", "init");
      await git("branch", "-M", "main");
      await git(
        "remote",
        "add",
        "origin",
        "https://github.com/e2e-exit/remote.git",
      );
      await git("update-ref", "refs/remotes/origin/main", "HEAD");
      await writeTextFile(`${worktree}/x.ts`, "export const y = 1\n");
      await git("commit", "-am", "change");

      const result = await commandOutput(runtimeExecPath(), {
        args: runtimeRunArgs(`${projectRoot}/main.ts`, [
          "review",
          "--remote",
          `--remote-host=${remote.url}`,
          "--remote-token=cmr_inline",
          "--json",
          "--disable-codegraph",
        ]),
        cwd: worktree,
        env: {
          ...envToObject(),
          CM_CONFIG_PATH: configPath,
          CM_REPOS_DIR: `${root}/repos`,
          NODE_EXTRA_CA_CERTS: ca,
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

function toolCalls(count: number) {
  return {
    ...running,
    toolCalls: Array.from({ length: count }, (_, i) => ({
      id: `call-${i}`,
      name: "no-such-tool",
      arguments: "{}",
    })),
  };
}

function syncBodies(remote: FakeRemote) {
  return remote.requests
    .filter((r) => r.path.endsWith("/sync"))
    .map(
      (r) => r.body as { afterLogSeq: number; toolResults: { id?: string }[] },
    );
}

test("review --remote: a tool call is answered in the next sync, then the result is printed", async () => {
  await runCli([toolCalls(1), done], ({ code, stdout, stderr, remote }) => {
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
    assert.equal(second!.toolResults.length, 1);
  });
});

test("review --remote: a superseded run exits 0 with the server's message", async () => {
  await runCli(
    [
      {
        ...running,
        status: "canceled",
        abort: { reason: "superseded", message: "A newer run took over." },
      },
    ],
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
    [
      {
        ...running,
        status: "failed",
        abort: { reason: "ai_failed", message: "The model did not answer." },
      },
    ],
    ({ code, stdout, stderr }) => {
      assert.equal(code, 3);
      assert.match(stdout + stderr, /ai_failed/);
      assert.match(stdout + stderr, /The model did not answer\./);
    },
  );
});

test("review --remote: more than 200 tool calls end the run", async () => {
  await runCli([toolCalls(201)], ({ code, stdout, stderr, remote }) => {
    assert.notEqual(code, 0);
    assert.match(stdout + stderr, /remote_tool_calls_exceeded/);
    assert.equal(syncBodies(remote).length, 1);
  });
});
