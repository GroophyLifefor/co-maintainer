/** `co-maintainer review owner/repo N` as a real process, when the repository
 * cannot be cloned.
 *
 * The reviewer reports "diff only: repo could not be cloned" through its
 * progress sink. `reviewer.test.ts` can pin the string, but only this test
 * proves the CLI hands the reviewer a sink, so a person actually sees the line.
 * GitHub is a small script, the model is the fake OpenRouter, and the clone is
 * pointed at a closed local port, so the run is offline and costs nothing.
 */
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** Plain .mjs: it runs as its own process, without the type-stripping loader. */
const FAKE_GH = `
const args = process.argv.slice(2);
const endpoint = args.find((a, i) => i > 0 && !a.startsWith("-")) ?? "";
const path = endpoint.split("?")[0];
function out(body) { process.stdout.write(JSON.stringify(body) + "\\n"); }
if (/\\/pulls\\/7\\/files$/.test(path)) {
  out(args.join(" ").includes("page=2") ? [] : [{
    filename: "a.ts", status: "added", additions: 1, deletions: 0, changes: 1,
    patch: "@@ -0,0 +1,1 @@\\n+const a = 1",
  }]);
} else if (/\\/pulls\\/7$/.test(path)) {
  out({ title: "Add a", body: "", head: { sha: "abc1234" }, base: { ref: "main", sha: "base0" } });
} else if (/\\/(comments|reviews)$/.test(path)) {
  out([]);
} else {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
`;

const NOTICE =
  "diff only: repo could not be cloned, run `gh auth setup-git` or set up a git credential helper";

test("a CLI review whose clone fails prints the diff only notice once", async () => {
  const root = await makeTempDir({ prefix: "cm-diff-only-" });
  let server: Awaited<ReturnType<typeof startFakeOpenRouter>> | undefined;
  try {
    server = await startFakeOpenRouter("success", {
      chatContent: () => JSON.stringify({ findings: [] }),
    });
    const repo = "acme/widgets";
    await mkdir(`${root}/repos/${repo}`, { recursive: true });
    await writeTextFile(
      `${root}/repos/${repo}/PR_REVIEW_GUIDE.md`,
      "# Review guide\n\nValidate values.\n",
    );
    const configPath = `${root}/config.json`;
    await writeTextFile(
      configPath,
      `${JSON.stringify({
        auth: "gh",
        ai: "openrouter",
        token: "fake-key",
        lowModel: "fake/model",
        highModel: "fake/model",
      })}\n`,
    );
    await writeTextFile(`${root}/gh.mjs`, FAKE_GH);
    const result = await new Command(runtimeExecPath(), {
      args: runtimeRunArgs(join(projectRoot, "main.ts"), [
        "review",
        repo,
        "7",
        "--disable-codegraph",
      ]),
      cwd: root,
      env: {
        ...envToObject(),
        CM_CONFIG_PATH: configPath,
        CM_REPOS_DIR: `${root}/repos`,
        CM_CLONES_DIR: `${root}/clones`,
        CM_OPENROUTER_URL: server.url,
        CM_GH_BIN: process.execPath,
        CM_GH_SCRIPT: `${root}/gh.mjs`,
        CM_APP_DB: `${root}/app.db`,
        LOCALAPPDATA: `${root}/localappdata`,
        XDG_CACHE_HOME: `${root}/cache`,
        HOME: `${root}/home`,
        USERPROFILE: `${root}/home`,
        // The clone goes to a closed local port: it fails at once, offline.
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "url.http://127.0.0.1:1/.insteadOf",
        GIT_CONFIG_VALUE_0: "https://github.com/",
        CM_FAKE_AI: undefined,
        CM_FAKE_REVIEW_FILE: undefined,
      },
      stdout: "piped",
      stderr: "piped",
      timeoutMs: 60_000,
    }).output();
    const output =
      new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    if (!output.includes(`[review] ${NOTICE}`)) {
      throw new Error(`the diff only notice is missing:\n${output}`);
    }
    const models = output.split("[review] models ·").length - 1;
    if (models !== 1) {
      throw new Error(`the models line printed ${models} times:\n${output}`);
    }
  } finally {
    try {
      await server?.close();
    } finally {
      await remove(root, { recursive: true });
    }
  }
});
