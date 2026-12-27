import assert from "node:assert/strict";
import { parseReviewArgs } from "./review_args.ts";
import { setCliInteractive } from "./args.ts";
import { writeUserConfig } from "../config.ts";
import { test } from "node:test";
import {
  deleteEnv,
  getEnv,
  makeTempDir,
  remove,
  setEnv,
  writeTextFile,
} from "../util/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

// These tests resolve the config or cache directory. Keep both in a temp
// home of this file's own, never the developer's real ones.
isolateTestFile();

test("parseReviewArgs: PR mode strips local-only flags before parseArgs", async () => {
  const parsed = await parseReviewArgs([
    "owner/repo",
    "42",
    "--json",
    "--fresh",
    "--to-branch=main",
    "--log-time",
    "--token=test",
    "--low-model=low/model",
    "--high-model=test/model",
  ]);
  if (parsed.mode !== "pr") throw new Error(`mode ${parsed.mode}`);
  if (!parsed.json || !parsed.fresh) throw new Error("flags not captured");
  if (parsed.options.prNumber !== 42) {
    throw new Error(`pr ${parsed.options.prNumber}`);
  }
});

test("parseReviewArgs: --allow-tool-install lands in the PR options", async () => {
  const parsed = await parseReviewArgs([
    "owner/repo",
    "42",
    "--allow-tool-install",
    "--token=test",
    "--low-model=low/model",
    "--high-model=test/model",
  ]);
  if (parsed.mode !== "pr") throw new Error(`mode ${parsed.mode}`);
  if (parsed.options.allowToolInstall !== true) {
    throw new Error(
      `allowToolInstall=${String(parsed.options.allowToolInstall)}`,
    );
  }
  if (parsed.allowToolInstall !== true) throw new Error("flag not captured");
});

test("parseReviewArgs: PR options leave --allow-tool-install unset by default", async () => {
  const parsed = await parseReviewArgs([
    "owner/repo",
    "42",
    "--token=test",
    "--low-model=low/model",
    "--high-model=test/model",
  ]);
  if (parsed.mode !== "pr") throw new Error(`mode ${parsed.mode}`);
  if (parsed.options.allowToolInstall !== false) {
    throw new Error(
      `allowToolInstall=${String(parsed.options.allowToolInstall)}`,
    );
  }
});

test("parseReviewArgs: --remote selects remote mode", async () => {
  const parsed = await parseReviewArgs(["--remote"]);
  if (parsed.mode !== "remote") {
    throw new Error(`expected remote mode, got ${parsed.mode}`);
  }
});

test("parseReviewArgs: --remote-byok and --no-remote-byok are captured", async () => {
  const on = await parseReviewArgs(["--remote", "--remote-byok"]);
  if (on.mode !== "remote" || on.remoteByok !== true) {
    throw new Error(`on: mode=${on.mode} remoteByok=${String(on.remoteByok)}`);
  }
  const off = await parseReviewArgs(["--remote", "--no-remote-byok"]);
  if (off.mode !== "remote" || off.remoteByok !== false) {
    throw new Error(
      `off: mode=${off.mode} remoteByok=${String(off.remoteByok)}`,
    );
  }
  const unset = await parseReviewArgs(["--remote"]);
  if (unset.mode !== "remote" || unset.remoteByok !== undefined) {
    throw new Error(
      `unset: mode=${unset.mode} remoteByok=${String(unset.remoteByok)}`,
    );
  }
});

test("parseReviewArgs: --remote-byok and --no-remote-byok together is rejected", async () => {
  let message: string | undefined;
  try {
    await parseReviewArgs(["--remote", "--remote-byok", "--no-remote-byok"]);
  } catch (thrown) {
    message = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (message !== "--remote-byok and --no-remote-byok cannot both be used") {
    throw new Error(`message: ${message}`);
  }
});

test("parseReviewArgs: --remote-byok without --remote is refused", async () => {
  let message: string | undefined;
  try {
    await parseReviewArgs(["--remote-byok"]);
  } catch (thrown) {
    message = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (message !== "--remote-byok requires --remote") {
    throw new Error(`message: ${message}`);
  }
});

test("parseReviewArgs: --remote-byok is refused for PR mode", async () => {
  let message: string | undefined;
  try {
    await parseReviewArgs([
      "owner/repo",
      "42",
      "--remote-byok",
      "--token=test",
    ]);
  } catch (thrown) {
    message = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (message !== "--remote-byok requires --remote") {
    throw new Error(`message: ${message}`);
  }
});

test("parseReviewArgs: --remote-byok is refused for PR mode even with --remote", async () => {
  let message: string | undefined;
  try {
    await parseReviewArgs([
      "owner/repo",
      "42",
      "--remote",
      "--remote-byok",
      "--token=test",
    ]);
  } catch (thrown) {
    message = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (
    message !== "--remote-byok is only for remote review without a PR number"
  ) {
    throw new Error(`message: ${message}`);
  }
});

test("parseReviewArgs: --json fails fast on a missing model instead of prompting", async () => {
  // `--json` is a machine-readable contract, so a missing value must fail fast,
  // never drive the prompt path. No provider ships a default model
  // now that models go stale, so `--json` without a model is an error, low
  // first because review asks for it first.
  // The parse reads the real config, so isolate it to prove the parse decides
  // on its own rather than inheriting whatever the developer has configured.
  const dir = await makeTempDir({ prefix: "cm-review-args-" });
  const previous = getEnv("CM_CONFIG_PATH");
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  try {
    await assertFailsFast(
      ["owner/repo", "42", "--json", "--token=test"],
      "Missing low model. Pass it as a CLI option when running without an interactive terminal",
    );
    await assertFailsFast(
      [
        "owner/repo",
        "42",
        "--json",
        "--token=test",
        "--low-model=low/model",
        "--high-model=test/model",
      ],
      undefined,
    );
  } finally {
    if (previous === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", previous);
    await remove(dir, { recursive: true });
  }
});

/** Runs `parseReviewArgs` with the interactive flag parked on true, so the only
 * path out of a missing value is the fast non-interactive `die`. When `message`
 * is given the parse must fail with exactly that message, otherwise it must
 * succeed. */
async function assertFailsFast(
  args: string[],
  message: string | undefined,
): Promise<void> {
  setCliInteractive(true);
  try {
    let parsed;
    try {
      parsed = await parseReviewArgs(args);
    } catch (thrown) {
      if (message === undefined) {
        throw new Error(
          `expected a parse, got ${thrown instanceof Error ? thrown.message : String(thrown)}`,
        );
      }
      const got = thrown instanceof Error ? thrown.message : String(thrown);
      if (got !== message) {
        throw new Error(`expected ${JSON.stringify(message)}, got ${got}`);
      }
      return;
    }
    if (message !== undefined) {
      throw new Error(
        `expected ${JSON.stringify(message)}, got mode ${parsed.mode}`,
      );
    }
    if (parsed.mode !== "pr") throw new Error(`mode ${parsed.mode}`);
    if (!parsed.options.lowModel || !parsed.options.highModel) {
      throw new Error("a model was not captured");
    }
  } finally {
    setCliInteractive(true);
  }
}

test("parseReviewArgs: --output=github is captured in every mode", async () => {
  const remote = await parseReviewArgs(["--remote", "--output=github"]);
  if (remote.mode !== "remote" || remote.output !== "github") {
    throw new Error(`remote: ${remote.mode} ${String(remote.output)}`);
  }
  const local = await parseReviewArgs(["--output=github"]);
  if (local.mode !== "local" || local.output !== "github") {
    throw new Error(`local: ${local.mode} ${String(local.output)}`);
  }
  const pr = await parseReviewArgs([
    "owner/repo",
    "42",
    "--output=github",
    "--token=test",
    "--low-model=low/model",
    "--high-model=test/model",
  ]);
  if (pr.mode !== "pr" || pr.output !== "github") {
    throw new Error(`pr: ${pr.mode} ${String(pr.output)}`);
  }
  const plain = await parseReviewArgs(["--remote"]);
  if (plain.output !== undefined) throw new Error("output is off by default");
});

test("parseReviewArgs: --output takes only github, and never together with --json", async () => {
  const message = async (args: string[]): Promise<string> => {
    try {
      await parseReviewArgs(args);
    } catch (thrown) {
      return thrown instanceof Error ? thrown.message : String(thrown);
    }
    throw new Error(`accepted ${args.join(" ")}`);
  };
  if ((await message(["--output=xml"])) !== "--output must be: github") {
    throw new Error("an unknown format must be named");
  }
  if ((await message(["--output="])) !== "--output must be: github") {
    throw new Error("an empty format is not github");
  }
  if (
    (await message(["--remote", "--output=github", "--json"])) !==
    "--output=github cannot be used with --json"
  ) {
    throw new Error("--json and --output=github conflict");
  }
});

test("parseReviewArgs: per-run system-prompt files are read into the options", async () => {
  const dir = await makeTempDir({ prefix: "cm-review-prompt-" });
  const previous = getEnv("CM_CONFIG_PATH");
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  try {
    const addPath = `${dir}/add.md`;
    const overridePath = `${dir}/override.md`;
    await writeTextFile(addPath, "Extra guidance.");
    await writeTextFile(overridePath, "Strict mode.");
    const parsed = await parseReviewArgs([
      "owner/repo",
      "42",
      `--system-prompt-file=${addPath}`,
      `--system-prompt-override-file=${overridePath}`,
      "--token=test",
      "--low-model=low/model",
      "--high-model=test/model",
    ]);
    if (parsed.mode !== "pr") throw new Error(`mode ${parsed.mode}`);
    if (parsed.options.reviewSystemPromptAdd !== "Extra guidance.") {
      throw new Error(`add: ${String(parsed.options.reviewSystemPromptAdd)}`);
    }
    if (parsed.options.reviewSystemPromptOverride !== "Strict mode.") {
      throw new Error(
        `override: ${String(parsed.options.reviewSystemPromptOverride)}`,
      );
    }
  } finally {
    if (previous === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", previous);
    await remove(dir, { recursive: true });
  }
});

test("parseReviewArgs: a per-run file over the repository's cap is refused", async () => {
  const dir = await makeTempDir({ prefix: "cm-review-prompt-limit-" });
  const previous = getEnv("CM_CONFIG_PATH");
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  try {
    await writeUserConfig({
      repos: { "owner/repo": { reviewSystemPromptMaxChars: 3 } },
    });
    const path = `${dir}/long.md`;
    await writeTextFile(path, "far too long");
    let message = "";
    try {
      await parseReviewArgs([
        "owner/repo",
        "42",
        `--system-prompt-file=${path}`,
        "--token=test",
        "--low-model=low/model",
        "--high-model=test/model",
      ]);
    } catch (thrown) {
      message = thrown instanceof Error ? thrown.message : String(thrown);
    }
    if (!/--system-prompt-file: must be at most 3 characters/.test(message)) {
      throw new Error(message || "the over-cap file was accepted");
    }

    let missing = "";
    try {
      await parseReviewArgs([
        "owner/repo",
        "42",
        `--system-prompt-file=${dir}/nope.md`,
        "--token=test",
        "--low-model=low/model",
        "--high-model=test/model",
      ]);
    } catch (thrown) {
      missing = thrown instanceof Error ? thrown.message : String(thrown);
    }
    if (!/--system-prompt-file: could not read/.test(missing)) {
      throw new Error(missing || "a missing file was accepted");
    }
  } finally {
    if (previous === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", previous);
    await remove(dir, { recursive: true });
  }
});

test("parseReviewArgs: --exclude is repeatable, reaches PR options and is stripped before parseArgs", async () => {
  const parsed = await parseReviewArgs([
    "owner/repo",
    "42",
    "--exclude=**/drizzle/meta/*.json",
    "--exclude=dist/**",
    "--token=test",
    "--low-model=low/model",
    "--high-model=test/model",
  ]);
  if (parsed.mode !== "pr") throw new Error("expected pr mode");
  assert.deepEqual(parsed.options.reviewExcludeGlobs, [
    "**/drizzle/meta/*.json",
    "dist/**",
  ]);
  assert.deepEqual(parsed.exclude, ["**/drizzle/meta/*.json", "dist/**"]);
});

test("parseReviewArgs: --exclude is read for local and remote review", async () => {
  const local = await parseReviewArgs(["--exclude=a/*.json"]);
  assert.deepEqual(local.exclude, ["a/*.json"]);
  const remote = await parseReviewArgs(["--remote", "--exclude=a/*.json"]);
  assert.deepEqual(remote.exclude, ["a/*.json"]);
});

test("parseReviewArgs: an unusable --exclude is refused", async () => {
  await assertFailsFast(
    ["--exclude=src/{a,b}.ts"],
    "--exclude: The glob src/{a,b}.ts uses { } or [ ], which are not supported. Pass one --exclude per pattern.",
  );
  await assertFailsFast(
    ["--exclude"],
    "--exclude needs a value: --exclude=GLOB",
  );
});
