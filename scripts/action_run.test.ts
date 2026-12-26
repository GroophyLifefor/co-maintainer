/** The GitHub Action's script and its manifest. The script runs for
 * real here, against a fake `npm` and a real `git`, so what the action does
 * with its inputs is checked without a GitHub runner. */
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirSync } from "../src/testing/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const script = join(here, "action_run.sh");
const FORK_NOTE =
  "Pull requests from forks do not receive repository secrets, so this step cannot run for them.";

type Run = { code: number | null; stdout: string; stderr: string };

function run(
  env: Record<string, string>,
  options: { cwd?: string; path?: string } = {},
): Run {
  const result = spawnSync("bash", [script], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: {
      PATH: options.path ?? process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      SYSTEMROOT: process.env.SYSTEMROOT ?? "",
      // The script installs into $RUNNER_TEMP/co-maintainer-run, which is
      // /tmp/co-maintainer-run when it is unset. Two suites running at once
      // would then install into and run from the same directory.
      RUNNER_TEMP: tempDirSync(),
      ...env,
    },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const base = {
  REMOTE_HOST: "https://review.example.com",
  REMOTE_TOKEN: "cmr_secret_token",
  ACTION_PATH: root,
  CM_ACTION_DRY_RUN: "1",
};

/** The `node <entry> …args` line the dry run prints. */
function runLine(result: Run): string {
  const line = result.stdout.split("\n").find((l) => l.startsWith("run node "));
  if (!line)
    throw new Error(`no run line printed:\n${result.stdout}${result.stderr}`);
  return line;
}

/** The `install <package> into <dir>` line the dry run prints. */
function installLine(result: Run): string {
  const line = result.stdout.split("\n").find((l) => l.startsWith("install "));
  if (!line)
    throw new Error(
      `no install line printed:\n${result.stdout}${result.stderr}`,
    );
  return line;
}

test("an empty remote-token stops the step with exit 2 and says why", () => {
  const result = run({ ...base, REMOTE_TOKEN: "" });
  if (result.code !== 2) throw new Error(`exit ${result.code}`);
  const want = `remote-token is empty. ${FORK_NOTE}`;
  if (result.stderr.trim() !== want) throw new Error(result.stderr);
  if (!result.stdout.includes(`::error title=co-maintainer::${want}`)) {
    throw new Error(`the annotation is missing:\n${result.stdout}`);
  }
  if (result.stdout.includes("run node")) throw new Error("nothing may run");
});

test("an empty remote-host stops the step the same way", () => {
  const result = run({ ...base, REMOTE_HOST: "" });
  if (result.code !== 2) throw new Error(`exit ${result.code}`);
  if (result.stderr.trim() !== `remote-host is empty. ${FORK_NOTE}`) {
    throw new Error(result.stderr);
  }
});

test("the token and the key are masked before anything else is printed", () => {
  const result = run({ ...base, REMOTE_BYOK: "sk-my-own-key" });
  const lines = result.stdout.split("\n");
  const token = lines.indexOf("::add-mask::cmr_secret_token");
  const key = lines.indexOf("::add-mask::sk-my-own-key");
  const command = lines.findIndex((l) => l.startsWith("run node "));
  if (token === -1 || key === -1) throw new Error(result.stdout);
  if (!(token < command && key < command)) {
    throw new Error("secrets must be masked before the command is shown");
  }
  const line = runLine(result);
  if (line.includes("cmr_secret_token") || line.includes("sk-my-own-key")) {
    throw new Error(`a secret is on the command line: ${line}`);
  }
});

test("the command is review --remote --output=github with the branches it was given", () => {
  const full = run({
    ...base,
    VERSION: "0.5.1",
    TO_BRANCH: "main",
    HEAD_REF: "feature/x",
  });
  if (full.code !== 0) throw new Error(`exit ${full.code}\n${full.stderr}`);
  const line = runLine(full);
  if (!line.includes("/node_modules/co-maintainer/dist/main.js")) {
    throw new Error(
      `the entry point is installed outside the checkout: ${line}`,
    );
  }
  if (
    !line.endsWith(
      "review --remote --output=github --to-branch=main --branch=feature/x",
    )
  ) {
    throw new Error(line);
  }
  const bare = run({ ...base, VERSION: "0.5.1" });
  if (!runLine(bare).endsWith("review --remote --output=github")) {
    throw new Error(`a push has no base or head branch: ${runLine(bare)}`);
  }
});

const BEFORE = "a".repeat(40);
const AFTER = "b".repeat(40);

test("on a push the step reviews the push: --range, the branch and the timeout", () => {
  const result = run({
    ...base,
    VERSION: "0.6.10",
    EVENT_NAME: "push",
    PUSH_BEFORE: BEFORE,
    PUSH_AFTER: AFTER,
    REF_NAME: "main",
    TIMEOUT_MINUTES: "15",
    // A push has no pull request base, whatever the input says.
    TO_BRANCH: "main",
  });
  if (result.code !== 0)
    throw new Error(`exit ${result.code}\n${result.stderr}`);
  const line = runLine(result);
  if (
    !line.endsWith(
      `review --remote --output=github --range=${BEFORE}..${AFTER} --branch=main --timeout-minutes=15`,
    )
  ) {
    throw new Error(line);
  }
  const fallback = run({
    ...base,
    VERSION: "0.6.10",
    EVENT_NAME: "push",
    PUSH_BEFORE: BEFORE,
    PUSH_AFTER: AFTER,
    REF_NAME: "main",
  });
  if (!runLine(fallback).endsWith("--timeout-minutes=10")) {
    throw new Error(`the timeout defaults to 10: ${runLine(fallback)}`);
  }
});

test("a push with a bad sha, branch or timeout stops the step with exit 2", () => {
  const push = {
    ...base,
    EVENT_NAME: "push",
    PUSH_BEFORE: BEFORE,
    PUSH_AFTER: AFTER,
    REF_NAME: "main",
  };
  const bads: Record<string, string>[] = [
    { PUSH_AFTER: "--help" },
    { PUSH_BEFORE: "HEAD~1" },
    { REF_NAME: "-x" },
    { TIMEOUT_MINUTES: "soon" },
    { TIMEOUT_MINUTES: "0" },
  ];
  for (const bad of bads) {
    const result = run({ ...push, ...bad });
    if (result.code !== 2) {
      throw new Error(`${JSON.stringify(bad)} gave exit ${result.code}`);
    }
  }
});

test("the version defaults to the one in the action's own package.json", () => {
  const wanted = (
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
  const result = run(base);
  if (!installLine(result).includes(`co-maintainer@${wanted} `)) {
    throw new Error(installLine(result));
  }
});

test("the key adds --remote-byok, and the test hook replaces the package", () => {
  const byok = run({ ...base, VERSION: "0.5.1", REMOTE_BYOK: "sk-k" });
  if (!runLine(byok).endsWith(" --remote-byok")) throw new Error(runLine(byok));
  const local = run({
    ...base,
    CM_ACTION_PACKAGE: "/tmp/co-maintainer-0.5.1.tgz",
  });
  if (!installLine(local).includes("/tmp/co-maintainer-0.5.1.tgz")) {
    throw new Error(installLine(local));
  }
});

test("inputs that could act as options or hide a secret are refused", () => {
  for (const [env, part] of [
    [{ VERSION: "--registry=https://evil.example" }, "version"],
    [{ TO_BRANCH: "--upload-pack=x" }, "to-branch"],
    [{ REMOTE_TOKEN: "line1\nline2" }, "REMOTE-TOKEN"],
    [{ REMOTE_BYOK: "line1\rline2" }, "REMOTE-BYOK"],
  ] as const) {
    const merged: Record<string, string> = { ...base, VERSION: "0.5.1" };
    Object.assign(merged, env);
    const result = run(merged);
    if (result.code !== 2) {
      throw new Error(`${JSON.stringify(env)}: exit ${result.code}`);
    }
    if (
      !result.stderr.includes(part.toLowerCase()) &&
      !result.stderr.includes(part)
    ) {
      throw new Error(`${part}: ${result.stderr}`);
    }
  }
});

test("the base branch is fetched first, and a failed fetch is a runtime error", () => {
  const repo = tempDirSync();
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "t@t"],
  ]) {
    spawnSync("git", args, { cwd: repo });
  }
  const result = run(
    {
      ...base,
      VERSION: "0.5.1",
      TO_BRANCH: "no-such-branch",
      CM_ACTION_DRY_RUN: "",
    },
    { cwd: repo },
  );
  if (result.code !== 3)
    throw new Error(`exit ${result.code}\n${result.stderr}`);
  if (
    !result.stderr.includes("Could not fetch the base branch no-such-branch")
  ) {
    throw new Error(result.stderr);
  }
});

test("a real run installs outside the checkout, passes host and keys by env, and passes the exit code through", () => {
  const bin = tempDirSync();
  const record = join(bin, "record");
  mkdirSync(record);
  // A fake `npm install` that writes the entry point the action then runs. The
  // entry records what it was called with so we can see the review got the
  // host and keys by environment and no secret on its argv.
  const npm = join(bin, "npm");
  writeFileSync(
    npm,
    `#!/usr/bin/env bash
dest=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--prefix" ]; then dest="$a"; fi
  prev="$a"
done
mkdir -p "$dest/node_modules/co-maintainer/dist"
printf '{"type":"commonjs","main":"dist/main.js"}' > "$dest/node_modules/co-maintainer/package.json"
cat > "$dest/node_modules/co-maintainer/dist/main.js" <<'JS'
const fs = require("fs");
const rec = process.env.CM_TEST_RECORD;
fs.writeFileSync(rec + "/argv.txt", process.argv.slice(2).join("\\n"));
fs.writeFileSync(
  rec + "/env.txt",
  Object.keys(process.env)
    .filter((k) => k.startsWith("CM_REMOTE"))
    .sort()
    .map((k) => k + "=" + process.env[k])
    .join("\\n"),
);
process.exit(7);
JS
exit 0
`,
  );
  chmodSync(npm, 0o755);
  // punctuation: code, the PATH separator on Windows is a semicolon
  const sep = process.platform === "win32" ? ";" : ":";
  const result = run(
    {
      ...base,
      CM_ACTION_DRY_RUN: "",
      VERSION: "0.5.1",
      REMOTE_BYOK: "sk-my-own-key",
      CM_TEST_RECORD: record,
    },
    { path: `${bin}${sep}${process.env.PATH ?? ""}` },
  );
  if (result.code !== 7) {
    throw new Error(
      `the exit code must pass through, got ${result.code}\n${result.stderr}`,
    );
  }
  const argv = readFileSync(join(record, "argv.txt"), "utf8");
  if (argv.includes("cmr_secret_token") || argv.includes("sk-my-own-key")) {
    throw new Error(`a secret reached the arguments:\n${argv}`);
  }
  if (!argv.includes("--remote-byok")) throw new Error(argv);
  const env = readFileSync(join(record, "env.txt"), "utf8");
  for (const line of [
    "CM_REMOTE_BYOK=sk-my-own-key",
    "CM_REMOTE_HOST=https://review.example.com",
    "CM_REMOTE_TOKEN=cmr_secret_token",
  ]) {
    if (!env.includes(line)) throw new Error(`missing ${line} in\n${env}`);
  }
});

const manifest = readFileSync(join(root, "action.yml"), "utf8");

test("action.yml keeps every documented input, with the documented defaults", () => {
  for (const input of [
    "remote-host",
    "remote-token",
    "remote-byok",
    "to-branch",
    "version",
    "node-version",
    "timeout-minutes",
  ]) {
    if (!new RegExp(`^  ${input}:`, "m").test(manifest)) {
      throw new Error(`the ${input} input is missing`);
    }
  }
  if (!/^\s+default: "24"$/m.test(manifest))
    throw new Error("node-version default");
  if (!manifest.includes("default: ${{ github.base_ref }}")) {
    throw new Error("to-branch must default to the pull request base");
  }
  if (!manifest.includes("using: composite"))
    throw new Error("not a composite action");
  if (!manifest.toLowerCase().includes("compatib")) {
    throw new Error("the compatibility promise belongs at the top of the file");
  }
});

test("no input is pasted into a script, they all go through env", () => {
  const lines = manifest.split("\n");
  lines.forEach((line, index) => {
    if (/^\s*run:/.test(line) && line.includes("${{")) {
      throw new Error(
        `line ${index + 1} puts an expression in a script: ${line}`,
      );
    }
  });
  const runAt = lines.findIndex((l) => /^\s*run:/.test(l));
  const after = lines.slice(runAt).join("\n");
  if (after.includes("inputs.")) {
    throw new Error("nothing after the script may read an input");
  }
  for (const name of [
    "REMOTE_HOST",
    "REMOTE_TOKEN",
    "REMOTE_BYOK",
    "TO_BRANCH",
    "VERSION",
  ]) {
    if (!new RegExp(`^\\s+${name}: \\$\\{\\{ inputs\\.`, "m").test(manifest)) {
      throw new Error(`${name} is not passed by env`);
    }
  }
});

const serverless = {
  MODE: "serverless",
  API_URL: "https://api.github.com",
  EVENT_NAME: "pull_request",
  THIS_REPOSITORY: "o/r",
  HEAD_REPOSITORY: "o/r",
  MODEL_KEY: "sk-model-key",
  LOW_MODEL_INPUT: "low/model",
  HIGH_MODEL_INPUT: "high/model",
  VERSION: "0.5.1",
  ACTION_PATH: root,
  CM_ACTION_DRY_RUN: "1",
};

test("serverless needs no server or remote token and runs a local review", () => {
  const result = run({ ...serverless, HEAD_REF: "feature/x" });
  if (result.code !== 0)
    throw new Error(`exit ${result.code}\n${result.stderr}`);
  const line = runLine(result);
  if (
    !line.endsWith(
      "review --output=github --disable-codegraph --ai=openrouter --low-model=low/model --high-model=high/model --branch=feature/x",
    )
  ) {
    throw new Error(line);
  }
  if (line.includes("sk-model-key")) throw new Error("the key is on argv");
  if (!result.stdout.includes("::add-mask::sk-model-key")) {
    throw new Error("the key is not masked");
  }
});

test("serverless on a GitHub API other than github.com stops before anything is installed", () => {
  const result = run({
    ...serverless,
    API_URL: "https://ghe.example.com/api/v3",
    // Even a fork with no key: the address is checked first.
    HEAD_REPOSITORY: "someone/r",
    MODEL_KEY: "",
  });
  const want =
    "Serverless CI works with github.com only. On GitHub Enterprise Server use CI with a server: https://docs.co-maintainer.com/docs/ci.html#ci-with-a-server";
  if (result.code !== 2) throw new Error(`exit ${result.code}`);
  if (result.stderr.trim() !== want) throw new Error(result.stderr);
  if (/^(install|run node) /m.test(result.stdout)) {
    throw new Error(`something was run:\n${result.stdout}`);
  }
});

test("serverless skips a fork pull request green, with a summary line", () => {
  for (const head of ["someone/r", ""]) {
    const summary = join(tempDirSync(), "summary.md");
    const result = run({
      ...serverless,
      HEAD_REPOSITORY: head,
      MODEL_KEY: "",
      GITHUB_STEP_SUMMARY: summary,
    });
    if (result.code !== 0) throw new Error(`exit ${result.code}`);
    if (/^(install|run node) /m.test(result.stdout)) {
      throw new Error(result.stdout);
    }
    const text = readFileSync(summary, "utf8");
    if (!text.includes("no model key for a fork pull request")) {
      throw new Error(text);
    }
  }
});

test("serverless refuses a push, a missing key or model, and an unknown mode", () => {
  for (const [env, part] of [
    [{ EVENT_NAME: "push" }, "pull requests only"],
    [{ MODEL_KEY: "" }, "model-key is empty"],
    [{ HIGH_MODEL_INPUT: "" }, "low-model and high-model are required"],
    [{ MODEL_KEY: "a\nb" }, "MODEL-KEY must be a single line"],
    [{ MODE: "serverles" }, "mode must be server or serverless"],
  ] as const) {
    const merged: Record<string, string> = { ...serverless };
    Object.assign(merged, env);
    const result = run(merged);
    if (result.code !== 2 || !result.stderr.includes(part)) {
      throw new Error(`${part}: exit ${result.code}\n${result.stderr}`);
    }
  }
  const keyless = run({
    ...serverless,
    MODEL_KEY: "",
    PROVIDER: "openai-compatible",
  });
  if (keyless.code !== 0) throw new Error(keyless.stderr);
});

test("serverless stops a review that runs past its limit, with no timeout command", () => {
  const bin = tempDirSync();
  const npm = join(bin, "npm");
  // punctuation: code, a shell script the test writes
  writeFileSync(
    npm,
    `#!/usr/bin/env bash
dest=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--prefix" ]; then dest="$a"; fi
  prev="$a"
done
mkdir -p "$dest/node_modules/co-maintainer/dist"
echo 'setInterval(() => {}, 1000);' > "$dest/node_modules/co-maintainer/dist/main.js"
`,
  );
  chmodSync(npm, 0o755);
  // A `timeout` that fails, so the limit can not come from it.
  const timeout = join(bin, "timeout");
  writeFileSync(timeout, "#!/usr/bin/env bash\nexit 99\n");
  chmodSync(timeout, 0o755);
  // punctuation: code, the PATH separator on Windows is a semicolon
  const sep = process.platform === "win32" ? ";" : ":";
  const result = run(
    {
      ...serverless,
      CM_ACTION_DRY_RUN: "",
      VERSION: "0.5.1",
      REVIEW_TIMEOUT_MINUTES: "1",
      CM_ACTION_MINUTE_MS: "500",
    },
    { path: `${bin}${sep}${process.env.PATH ?? ""}` },
  );
  if (
    result.code !== 3 ||
    !result.stderr.includes("did not finish in 1 minutes")
  ) {
    throw new Error(`exit ${result.code}\n${result.stderr}`);
  }
});

const serverlessInit = {
  ...serverless,
  COMMAND: "init",
  EVENT_NAME: "workflow_dispatch",
  HEAD_REPOSITORY: "",
  GITHUB_TOKEN_INPUT: "ghs_token",
};

test("serverless init runs init with a token, and no base branch or head", () => {
  const result = run({
    ...serverlessInit,
    TO_BRANCH: "main",
    HEAD_REF: "feature/x",
  });
  if (result.code !== 0)
    throw new Error(`exit ${result.code}\n${result.stderr}`);
  const line = runLine(result);
  if (
    !line.endsWith(
      "init o/r --auth=pat --ai=openrouter --low-model=low/model --high-model=high/model",
    )
  ) {
    throw new Error(line);
  }
  if (!result.stdout.includes("::add-mask::ghs_token")) {
    throw new Error("the token must be masked");
  }
});

test("init is refused outside workflow_dispatch, server mode or a known command", () => {
  const cases: [Record<string, string>, string][] = [
    [
      { ...serverlessInit, EVENT_NAME: "pull_request" },
      "Run command: init on workflow_dispatch.",
    ],
    [{ ...serverlessInit, GITHUB_TOKEN_INPUT: "" }, "github-token is empty."],
    [{ ...base, COMMAND: "init" }, "command: init needs mode: serverless."],
    [
      { ...serverless, COMMAND: "sync" },
      "command must be review, prepare-fork or init.",
    ],
  ];
  for (const [env, message] of cases) {
    const result = run(env);
    if (result.code !== 2 || result.stderr.trim() !== message) {
      throw new Error(`exit ${result.code}: ${result.stderr}`);
    }
  }
});

test("prepare-fork runs on pull_request without a key and installs nothing", () => {
  const event = join(tempDirSync(), "event.json");
  // A pull request of the repository itself: nothing to prepare, so the
  // real script reads the event and makes no request.
  writeFileSync(
    event,
    JSON.stringify({
      repository: { full_name: "o/r" },
      pull_request: { number: 1, head: { repo: { full_name: "o/r" } } },
    }),
  );
  const result = run({
    ...serverless,
    COMMAND: "prepare-fork",
    HEAD_REPOSITORY: "someone/r",
    MODEL_KEY: "",
    LOW_MODEL_INPUT: "",
    HIGH_MODEL_INPUT: "",
    CM_ACTION_DRY_RUN: "",
    GITHUB_EVENT_PATH: event,
  });
  if (result.code !== 0 || !result.stdout.includes("nothing to prepare")) {
    throw new Error(`exit ${result.code}\n${result.stdout}${result.stderr}`);
  }
  for (const env of [{ EVENT_NAME: "workflow_run" }, { MODE: "server" }]) {
    const refused = run({ ...serverless, COMMAND: "prepare-fork", ...env });
    if (refused.code !== 2 || !refused.stderr.includes("prepare-fork needs")) {
      throw new Error(`exit ${refused.code}\n${refused.stderr}`);
    }
  }
});

test("workflow_run reviews a fork's pull request and needs the key", () => {
  // The event has no pull request, so the head repository is empty.
  const stage2 = {
    ...serverless,
    EVENT_NAME: "workflow_run",
    HEAD_REPOSITORY: "",
  };
  const result = run(stage2);
  if (
    result.code !== 0 ||
    !runLine(result).includes("review --output=github")
  ) {
    throw new Error(`exit ${result.code}\n${result.stdout}${result.stderr}`);
  }
  const keyless = run({ ...stage2, MODEL_KEY: "" });
  if (keyless.code !== 2) throw new Error(`exit ${keyless.code}`);
});

test("the manifest gives the token only to the fork stages and checks nothing out", () => {
  if (manifest.includes("actions/checkout")) throw new Error("a checkout");
  if (
    !manifest.includes(
      "FORK_TOKEN: ${{ (github.event_name == 'workflow_run' || inputs.command == 'prepare-fork') && github.token || '' }}",
    )
  ) {
    throw new Error("the token reaches other runs");
  }
});
