/** `co-maintainer review owner/repo N` with a flag only a local review reads,
 * as a real process.
 *
 * `--branch`, `--to-branch` and `--repo` do nothing for a pull request. The
 * run names them, never their values, and reviews as before. GitHub is a small
 * script, the model is the fake OpenRouter.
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
    patch: "@@ -0,0 +1,1 @@\\n+done()",
  }]);
} else if (/\\/pulls\\/7$/.test(path)) {
  out({ title: "Add things", body: "", head: { sha: "sha1" }, base: { ref: "main", sha: "base0" } });
} else if (/\\/(comments|reviews)$/.test(path)) {
  out([]);
} else {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
`;

type Run = { code: number; stdout: string; stderr: string };

async function withPullRequest(
  body: (review: (extra: string[]) => Promise<Run>) => Promise<void>,
): Promise<void> {
  const root = await makeTempDir({ prefix: "cm-pr-ignored-" });
  const server = await startFakeOpenRouter("success", {
    chatContent: () => JSON.stringify({ findings: [] }),
  });
  try {
    const repo = "acme/widgets";
    await mkdir(`${root}/repos/${repo}`, { recursive: true });
    await writeTextFile(
      `${root}/repos/${repo}/PR_REVIEW_GUIDE.md`,
      "# Review guide\n\nValidate values.\n",
    );
    await writeTextFile(
      `${root}/config.json`,
      `${JSON.stringify({
        auth: "gh",
        ai: "openrouter",
        token: "fake-key",
        lowModel: "fake/model",
        highModel: "fake/model",
      })}\n`,
    );
    await writeTextFile(`${root}/gh.mjs`, FAKE_GH);
    await writeTextFile(`${root}/intent.md`, "Add a call.\n");
    await writeTextFile(`${root}/prompt.md`, "Be brief.\n");

    await body(async (extra) => {
      const result = await new Command(runtimeExecPath(), {
        args: runtimeRunArgs(join(projectRoot, "main.ts"), [
          "review",
          repo,
          "7",
          "--disable-codegraph",
          "--review-upstream",
          ...extra,
        ]),
        cwd: root,
        env: {
          ...envToObject(),
          CM_CONFIG_PATH: `${root}/config.json`,
          CM_REPOS_DIR: `${root}/repos`,
          CM_OPENROUTER_URL: server.url,
          CM_GH_BIN: process.execPath,
          CM_GH_SCRIPT: `${root}/gh.mjs`,
          CM_APP_DB: `${root}/app.db`,
          LOCALAPPDATA: `${root}/localappdata`,
          XDG_CACHE_HOME: `${root}/cache`,
          GITHUB_STEP_SUMMARY: `${root}/summary.md`,
          GITHUB_OUTPUT: `${root}/github_output`,
          CM_FAKE_AI: undefined,
          CM_FAKE_REVIEW_FILE: undefined,
        },
        stdout: "piped",
        stderr: "piped",
        timeoutMs: 60_000,
      }).output();
      return {
        code: result.code,
        stdout: new TextDecoder().decode(result.stdout),
        stderr: new TextDecoder().decode(result.stderr),
      };
    });
  } finally {
    await server.close();
    await remove(root, { recursive: true });
  }
}

/** `--branch` is not a part of `--to-branch`, so a plain search tells them
 * apart. */
const IGNORED = ["--to-branch", "--branch", "--repo"];

function describe(run: Run): string {
  return `exit ${run.code}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`;
}

/** The review ran to its end. */
function assertReviewed(run: Run): void {
  if (run.code !== 0 || !/Summary: 0 new/.test(run.stdout)) {
    throw new Error(`the review did not finish: ${describe(run)}`);
  }
}

/** Every string that is an entry of some array in the document. */
function listed(value: unknown): string[] {
  if (value === null || typeof value !== "object") return [];
  const items = Object.values(value);
  const own = Array.isArray(value)
    ? items.filter((item): item is string => typeof item === "string")
    : [];
  return [...own, ...items.flatMap(listed)];
}

/** The JSON names the flag, with or without its dashes in a list of names. */
function jsonNames(document: unknown, flag: string): boolean {
  return (
    JSON.stringify(document).includes(flag) ||
    listed(document).includes(flag.slice(2))
  );
}

test("a PR review names --to-branch on stderr, not its value, and goes on", async () => {
  await withPullRequest(async (review) => {
    const run = await review(["--to-branch=secret-branch"]);
    assertReviewed(run);
    if (!run.stderr.includes("--to-branch")) {
      throw new Error(`--to-branch was not named: ${describe(run)}`);
    }
    if (`${run.stdout}${run.stderr}`.includes("secret-branch")) {
      throw new Error(`the value was printed: ${describe(run)}`);
    }
  });
});

test("a PR review names both --repo and --branch and prints neither value", async () => {
  await withPullRequest(async (review) => {
    const run = await review(["--repo=acme/other", "--branch=feature-x"]);
    assertReviewed(run);
    for (const flag of ["--repo", "--branch"]) {
      if (!run.stderr.includes(flag)) {
        throw new Error(`${flag} was not named: ${describe(run)}`);
      }
    }
    for (const value of ["acme/other", "feature-x"]) {
      if (`${run.stdout}${run.stderr}`.includes(value)) {
        throw new Error(`${value} was printed: ${describe(run)}`);
      }
    }
  });
});

test("a PR review with --json lists the ignored flag names inside the JSON", async () => {
  await withPullRequest(async (review) => {
    const run = await review([
      "--json",
      "--to-branch=secret-branch",
      "--branch=feature-x",
      "--repo=acme/other",
    ]);
    if (run.code !== 0) throw new Error(describe(run));
    // The whole of stdout parses, so nothing was printed beside the JSON.
    const document: unknown = JSON.parse(run.stdout);
    for (const flag of IGNORED) {
      if (!jsonNames(document, flag)) {
        throw new Error(`${flag} is not in the JSON: ${run.stdout}`);
      }
    }
    for (const value of ["secret-branch", "feature-x", "acme/other"]) {
      if (`${run.stdout}${run.stderr}`.includes(value)) {
        throw new Error(`${value} was printed: ${describe(run)}`);
      }
    }
  });
});

test("a PR review names only the ignored flag among flags it uses", async () => {
  await withPullRequest(async (review) => {
    const used = [
      "--fresh",
      "--allow-tool-install",
      "--include-extension-markdowns",
      "--exclude=docs/**",
      "--intent-file=intent.md",
      "--system-prompt-file=prompt.md",
    ];
    const usedNames = used.map((flag) => flag.split("=")[0]!);
    const assertNoneNamed = (run: Run, names: string[]) => {
      for (const flag of names) {
        if (run.stderr.includes(flag)) {
          throw new Error(`${flag} was named: ${describe(run)}`);
        }
      }
    };

    const plain = await review([...used, "--output=github"]);
    if (plain.code !== 0) throw new Error(describe(plain));
    assertNoneNamed(plain, [...IGNORED, ...usedNames, "--output"]);

    const json = await review([...used, "--json"]);
    if (json.code !== 0) throw new Error(describe(json));
    const document = JSON.parse(json.stdout) as { ignoredFlags?: unknown[] };
    for (const flag of [...IGNORED, ...usedNames, "--json"]) {
      if (jsonNames(document, flag)) {
        throw new Error(`${flag} is in the JSON: ${json.stdout}`);
      }
    }
    if (document.ignoredFlags?.length) {
      throw new Error(`ignored flags listed: ${json.stdout}`);
    }

    // The same run with one flag the pull request review does not read.
    const mixed = await review([...used, "--to-branch=secret-branch"]);
    assertReviewed(mixed);
    if (!mixed.stderr.includes("--to-branch")) {
      throw new Error(`--to-branch was not named: ${describe(mixed)}`);
    }
    assertNoneNamed(mixed, usedNames);
  });
});

test("a PR review still refuses --remote-token and does not print it", async () => {
  await withPullRequest(async (review) => {
    const run = await review(["--remote-token=abc123"]);
    if (run.code === 0) throw new Error(`accepted: ${describe(run)}`);
    if (
      !run.stderr.includes("--remote-host and --remote-token require --remote")
    ) {
      throw new Error(`the error changed: ${describe(run)}`);
    }
    if (`${run.stdout}${run.stderr}`.includes("abc123")) {
      throw new Error(`the token was printed: ${describe(run)}`);
    }
  });
});
