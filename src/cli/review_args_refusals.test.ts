import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateTestFile } from "../testing/locations.ts";
import { parseReviewArgs } from "./review_args.ts";

// The parse reads the config, so keep it in a temp home of this file's own.
isolateTestFile();

const RANGE = `--range=${"a".repeat(40)}..${"b".repeat(40)}`;
const PR = [
  "owner/repo",
  "42",
  "--token=test",
  "--low-model=low/model",
  "--high-model=test/model",
];
const PROMPT_WITH_RANGE =
  "--system-prompt-file and --system-prompt-override-file are not supported with --range. Save the instructions for the repository with set --repo --review-system-prompt instead.";
const USAGE =
  "Usage: co-maintainer review [options]\n" +
  "       co-maintainer review owner/repo PR_NUMBER [options]";

async function refused(args: string[], message: string): Promise<void> {
  await assert.rejects(parseReviewArgs(args), { message }, args.join(" "));
}

test("parseReviewArgs: remote-only and diagram flags are refused in their order", async () => {
  // Each line also carries the flags of the checks after it.
  await refused(
    ["--remote", "--experimental-siwc", "--diagram-runtime=local"],
    "--experimental-siwc cannot be used with --remote",
  );
  await refused(
    ["--remote-host=h", "--remote-byok", RANGE],
    "--remote-host and --remote-token require --remote",
  );
  await refused(
    ["--remote-token=t"],
    "--remote-host and --remote-token require --remote",
  );
  await refused(["--no-remote-byok", RANGE], "--remote-byok requires --remote");
  await refused(
    ["--remote", "--plantuml-server=u", RANGE, "--fresh"],
    "--plantuml-server cannot be used with --remote. The server uses the diagram settings saved for the repository.",
  );
  await refused([RANGE, "--timeout-minutes=5"], "--range requires --remote");
  await refused(["--timeout-minutes=5"], "--timeout-minutes requires --remote");
});

test("parseReviewArgs: what --range does not take is refused in its order", async () => {
  const range = ["--remote", RANGE];
  await refused(
    [...range, "--intent-file=a", "--with=../a", "--fresh"],
    "--intent-file is not supported with --range",
  );
  await refused(
    [...range, "--with=../a", "--fresh"],
    "--with is not supported with --range",
  );
  await refused(
    [...range, "--fresh", "--system-prompt-file=a"],
    "--range cannot be used with --fresh or --to-branch",
  );
  await refused(
    [...range, "--to-branch=main"],
    "--range cannot be used with --fresh or --to-branch",
  );
  await refused([...range, "--system-prompt-file=a"], PROMPT_WITH_RANGE);
  await refused(
    [...range, "--system-prompt-override-file=a"],
    PROMPT_WITH_RANGE,
  );
});

test("parseReviewArgs: a pull request review refuses remote and sync flags", async () => {
  await refused(
    [...PR, "--remote", "--remote-host=h", "--remote-byok"],
    "--remote-host is only for remote review without a PR number",
  );
  await refused(
    [...PR, "--remote"],
    "--remote is only for local review without a PR number",
  );
  await refused(
    [...PR, "--sync-before-review"],
    "--sync-before-review is not supported for PR review",
  );
});

test("parseReviewArgs: one positional argument, or a wrong pair, shows the usage", async () => {
  await refused(["owner/repo"], USAGE);
  await refused(["owner", "42"], USAGE);
  await refused(["owner/repo", "x"], USAGE);
});
