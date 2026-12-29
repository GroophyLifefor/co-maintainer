/** A model answer that cannot be read fails a remote review: the server
 * reports a failure and the real CLI client exits 3 with the cause. This is
 * also what the GitHub Action runs. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.ts";
import { serveHttp } from "../server/http.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { reposDir, writeUserConfig } from "../config.ts";
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import {
  Command,
  deleteEnv,
  getEnv,
  mkdirPath,
  removePath,
  runtimeExecPath,
  runtimeRunArgs,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { envToObject } from "../util/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { startWorkerLoop, stopWorkerLoop } from "./jobs.ts";
import { registerRemoteReviewHandler } from "./remote_review.ts";
import { createRemoteToken } from "./remote_tokens.ts";

isolateTestFile();

const REPO = "acme/widgets";
const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await new Command("git", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
}

async function makeWorktree(root: string): Promise<string> {
  const worktree = `${root}/worktree`;
  await mkdirPath(worktree, { recursive: true });
  await git(worktree, ["init", "-b", "main"]);
  await git(worktree, ["config", "user.email", "t@t"]);
  await git(worktree, ["config", "user.name", "t"]);
  await writeTextFile(`${worktree}/x.ts`, "export const y = 0\n");
  await git(worktree, ["add", "x.ts"]);
  await git(worktree, ["commit", "-m", "init"]);
  const url = `https://github.com/${REPO}.git`;
  await git(worktree, ["remote", "add", "origin", url]);
  await git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  await writeTextFile(`${worktree}/x.ts`, "export const y = 1\n");
  await git(worktree, ["commit", "-am", "change"]);
  return worktree;
}

/** Runs every cleanup, then reports the ones that failed. */
async function runAll(cleanups: (() => unknown)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "cleanup failed");
}

async function remoteReview(reply: {
  chatContent?: () => string;
  finishReason?: string;
  chatCost?: number;
}): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  chatCalls: number;
  row: unknown;
}> {
  // Each step registers its own cleanup, so a setup that fails half way and a
  // cleanup that rejects still release everything else.
  const cleanups: (() => unknown)[] = [];
  try {
    const root = tempDirSync();
    cleanups.push(() => removePath(root, { recursive: true }));
    const provider = await startFakeOpenRouter("success", reply);
    cleanups.push(() => provider.close());
    const env: Record<string, string> = {
      CM_APP_DB: `${root}/app.db`,
      CM_CONFIG_PATH: `${root}/config.json`,
      CM_REPOS_DIR: `${root}/repos`,
      CM_OPENROUTER_URL: provider.url,
      LOCALAPPDATA: `${root}/cache`,
      XDG_CACHE_HOME: `${root}/cache`,
    };
    const names = [...Object.keys(env), "CM_FAKE_AI"];
    const saved = new Map(names.map((name) => [name, getEnv(name)]));
    cleanups.push(() => {
      for (const [name, value] of saved) {
        if (value === undefined) deleteEnv(name);
        else setEnv(name, value);
      }
    });
    for (const [name, value] of Object.entries(env)) setEnv(name, value);
    deleteEnv("CM_FAKE_AI");
    const port = await freePort();

    cleanups.push(() => closeAppDb());
    await openAppDb();
    registerRemoteReviewHandler();
    await writeUserConfig({
      ai: "openrouter",
      token: "server-key",
      lowModel: "fake/model",
      highModel: "fake/model",
      auth: "gh",
    });
    activateRepo(REPO, undefined);
    markKnowledgeBuilt(REPO, "abc");
    await mkdirPath(`${reposDir()}/${REPO}`, { recursive: true });
    await writeTextFile(
      `${reposDir()}/${REPO}/PR_REVIEW_GUIDE.md`,
      "# Guide\n",
    );
    const { token } = await createRemoteToken("cli");
    const app = createApp({ password: "pw" });
    const server = serveHttp((request) => app.fetch(request), port);
    cleanups.push(() => server.shutdown());
    await server.ready;
    cleanups.push(() => stopWorkerLoop());
    startWorkerLoop(50);

    const result = await new Command(runtimeExecPath(), {
      args: runtimeRunArgs(join(projectRoot, "main.ts"), [
        "review",
        "--remote",
        `--remote-host=http://127.0.0.1:${port}`,
        `--remote-token=${token}`,
        "--disable-codegraph",
      ]),
      cwd: await makeWorktree(root),
      env: {
        ...envToObject(),
        CM_CONFIG_PATH: `${root}/client.json`,
      },
      stdout: "piped",
      stderr: "piped",
      timeoutMs: 60_000,
    }).output();
    return {
      code: result.code,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
      chatCalls: provider.requests.filter((body) => "messages" in body).length,
      row: getAppDb()
        .prepare("SELECT status, cost, cost_status, billed_to FROM reviews")
        .get(),
    };
  } finally {
    await runAll(cleanups.reverse());
  }
}

for (const [cause, reply] of [
  ["model answer was not valid JSON", { chatContent: () => "Looks fine." }],
  ["model answer was cut off at the token limit", { finishReason: "length" }],
] as const) {
  test(`remote review exits 3 when the ${cause}`, async () => {
    const run = await remoteReview(reply);
    if (run.code !== 3 || !run.stderr.includes(cause)) {
      throw new Error(`exit ${run.code}\n${run.stdout}${run.stderr}`);
    }
  });
}

test("a failed remote review records what it spent", async () => {
  const run = await remoteReview({
    chatContent: () => "Looks fine.",
    chatCost: 0.25,
  });
  assert.ok(run.chatCalls > 0, run.stderr);
  assert.deepStrictEqual(
    { ...(run.row as object) },
    {
      status: "failed",
      cost: 0.25 * run.chatCalls,
      cost_status: "known",
      billed_to: "server",
    },
  );
});

test("remote review exits 0 on a readable answer with no finding", async () => {
  const run = await remoteReview({});
  if (run.code !== 0) {
    throw new Error(`exit ${run.code}\n${run.stdout}${run.stderr}`);
  }
});
