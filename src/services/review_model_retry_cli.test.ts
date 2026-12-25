/** Model call retries from the command line: a local review tries again and
 * stops waiting on Ctrl-C, and init keeps only the batch's own retry. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  envToObject,
  makeTempDir,
  mkdir,
  remove,
  writeTextFile,
} from "../util/runtime.ts";
import {
  Command,
  runtimeExecPath,
  runtimeRunArgs,
} from "../testing/runtime.ts";
import {
  createCliHarness,
  writeHarnessConfig,
} from "../testing/cli_harness.ts";
import { promptOf } from "../testing/fake_openrouter.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const CONFIG = {
  auth: "gh",
  ai: "openrouter",
  token: "fake-key",
  lowModel: "fake/model",
  highModel: "fake/model",
};

type Answer = { status: number; retryAfter?: string };

/** An OpenRouter that gives the scripted failures first, then a clean review.
 * `prompts` holds the prompt of every chat call. */
async function startProvider(failure: (call: number) => Answer | undefined) {
  const prompts: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [] }));
        return;
      }
      prompts.push(
        promptOf(JSON.parse(Buffer.concat(chunks).toString()) as never),
      );
      const failed = failure(prompts.length);
      response.writeHead(failed?.status ?? 200, {
        "content-type": "application/json",
        ...(failed?.retryAfter ? { "retry-after": failed.retryAfter } : {}),
      });
      response.end(
        JSON.stringify(
          failed
            ? { error: { message: "the provider is busy" } }
            : {
                choices: [
                  {
                    finish_reason: "stop",
                    message: { role: "assistant", content: '{"findings":[]}' },
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 },
              },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/api/v1/chat/completions`,
    prompts,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await new Command("git", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

/** A guide, a checkout with one commit to review and a config, under `root`.
 * Returns how to start `review` there. */
async function localReview(root: string, url: string) {
  const repo = "e2e-retry/app";
  await mkdir(`${root}/repos/${repo}`, { recursive: true });
  await writeTextFile(
    `${root}/repos/${repo}/PR_REVIEW_GUIDE.md`,
    "# Review guide\n\nBe terse.\n",
  );
  const worktree = `${root}/worktree`;
  await mkdir(worktree, { recursive: true });
  await git(worktree, ["init"]);
  await git(worktree, ["config", "user.email", "t@t"]);
  await git(worktree, ["config", "user.name", "t"]);
  await writeTextFile(`${worktree}/x.ts`, "export const y = 0\n");
  await git(worktree, ["add", "x.ts"]);
  await git(worktree, ["commit", "-m", "init"]);
  await git(worktree, ["branch", "-M", "main"]);
  const origin = `https://github.com/${repo}.git`;
  await git(worktree, ["remote", "add", "origin", origin]);
  await git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  await writeTextFile(`${worktree}/x.ts`, "export const y = 1\n");
  await git(worktree, ["commit", "-am", "change"]);
  await writeTextFile(`${root}/config.json`, JSON.stringify(CONFIG));
  return {
    args: runtimeRunArgs(join(projectRoot, "main.ts"), [
      "review",
      `--repo=${repo}`,
      "--disable-codegraph",
    ]),
    options: {
      cwd: worktree,
      env: {
        ...envToObject(),
        CM_CONFIG_PATH: `${root}/config.json`,
        CM_REPOS_DIR: `${root}/repos`,
        CM_OPENROUTER_URL: url,
        LOCALAPPDATA: `${root}/localappdata`,
        XDG_CACHE_HOME: `${root}/cache`,
        CM_FAKE_AI: undefined,
        CM_FAKE_REVIEW_FILE: undefined,
      },
    },
  };
}

test("CLI review: a 503 then a review succeeds after 2 calls", async () => {
  const root = await makeTempDir({ prefix: "cm-retry-cli-" });
  try {
    const provider = await startProvider((call) =>
      call === 1 ? { status: 503 } : undefined,
    );
    try {
      const { args, options } = await localReview(root, provider.url);
      const result = await new Command(runtimeExecPath(), {
        args,
        ...options,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const output =
        new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr);
      assert.equal(result.code, 0, output);
      assert.equal(provider.prompts.length, 2, output);
    } finally {
      await provider.close();
    }
  } finally {
    await remove(root, { recursive: true });
  }
});

// Windows has no SIGINT to send to a child process.
test(
  "CLI review: Ctrl-C during the wait ends the run with no further call",
  { skip: process.platform === "win32" },
  async () => {
    const root = await makeTempDir({ prefix: "cm-retry-int-" });
    try {
      const provider = await startProvider(() => ({
        status: 429,
        retryAfter: "60",
      }));
      try {
        const { args, options } = await localReview(root, provider.url);
        const child = spawn(runtimeExecPath(), args, {
          ...options,
          stdio: "ignore",
        });
        let ended = false;
        const exit = new Promise<void>((resolve) =>
          child.on("exit", () => {
            ended = true;
            resolve();
          }),
        );
        try {
          const pause = (ms: number) =>
            new Promise((resolve) => setTimeout(resolve, ms));
          const deadline = Date.now() + 30_000;
          while (!provider.prompts.length && !ended && Date.now() < deadline) {
            await pause(50);
          }
          await pause(1_000);
          assert.ok(!ended, "the review did not wait to try again");
          child.kill("SIGINT");
          await Promise.race([exit, pause(10_000)]);
          assert.ok(ended, "Ctrl-C did not end the wait");
          assert.equal(provider.prompts.length, 1);
        } finally {
          if (!ended) child.kill("SIGKILL");
          await exit;
        }
      } finally {
        await provider.close();
      }
    } finally {
      await remove(root, { recursive: true });
    }
  },
);

test("init: a unit answered with 529 is called no more times than the batch allows", async () => {
  const provider = await startProvider(() => ({ status: 529 }));
  try {
    const harness = await createCliHarness();
    try {
      await writeHarnessConfig(`${harness.home}/config/config.json`, CONFIG);
      const result = await harness.run({
        args: ["init", "fixture/repo", "--include-codebase"],
        openrouterUrl: provider.url,
        env: { CM_FAKE_AI: undefined, CM_FAKE_REVIEW_FILE: undefined },
      });
      const calls = new Map<string, number>();
      for (const prompt of provider.prompts) {
        calls.set(prompt, (calls.get(prompt) ?? 0) + 1);
      }
      assert.ok(calls.size > 0, `${result.stdout}${result.stderr}`);
      // MAX_ATTEMPTS in src/ai/batch.ts.
      for (const count of calls.values()) assert.equal(count, 3);
    } finally {
      await harness.cleanup();
    }
  } finally {
    await provider.close();
  }
});
