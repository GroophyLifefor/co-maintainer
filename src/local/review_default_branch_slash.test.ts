/** A local review without `--to-branch`, in a repository whose default branch
 * is `release/1.x`, compares against `release/1.x`. */
import { test } from "node:test";
import { commandOutput } from "../util/runtime.ts";
import { runtimeExecPath, writeTextFile } from "../testing/runtime.ts";
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import { createLocalReviewSandbox } from "../testing/local_review_sandbox.ts";

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await commandOutput("git", { args, cwd });
  if (result.code !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

test("a local review compares against a default branch named release/1.x", async () => {
  // The sandbox starts one commit ahead of `origin/main`. That commit becomes
  // the tip of `release/1.x`, and `main` stays one commit behind it.
  const sandbox = await createLocalReviewSandbox();
  const openrouter = await startFakeOpenRouter("success");
  try {
    const cwd = sandbox.worktree;
    await git(cwd, ["update-ref", "refs/remotes/origin/release/1.x", "HEAD"]);
    await git(cwd, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/release/1.x",
    ]);
    await git(cwd, ["commit", "--allow-empty", "-m", "on the branch"]);
    await writeTextFile(`${cwd}/feature.ts`, "export const feature = 1;\n");
    await git(cwd, ["add", "feature.ts"]);
    await git(cwd, ["commit", "-m", "feature"]);

    const result = await commandOutput(runtimeExecPath(), {
      args: sandbox.reviewArgs(["--json"]),
      cwd,
      // A fetch of a branch that does not exist must not reach the network.
      env: { ...sandbox.env(openrouter.url), GIT_ALLOW_PROTOCOL: "file" },
    });
    const stdout = new TextDecoder().decode(result.stdout);
    const output = `exit ${result.code}\nstdout:\n${stdout}\nstderr:\n${new TextDecoder().decode(result.stderr)}`;
    const body = JSON.parse(stdout.trim()) as {
      ok?: boolean;
      base?: { label?: string };
    };
    if (body.ok !== true || body.base?.label !== "origin/release/1.x") {
      throw new Error(output);
    }
    // Against `main` the review would include `x.ts` as well.
    const sent = JSON.stringify(openrouter.requests);
    if (!sent.includes("feature.ts") || sent.includes("x.ts")) {
      throw new Error(`wrong files sent to the model\n${output}`);
    }
  } finally {
    await openrouter.close();
    await sandbox.cleanup();
  }
});
