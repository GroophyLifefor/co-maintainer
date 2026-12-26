/** A mistyped flag such as `--tokn=<secret>` must not put the value in the
 * terminal or a CI log: the error names the flag only. These run the real CLI
 * and read both streams. */
import { test } from "node:test";
import { createCliHarness, type CliResult } from "../testing/cli_harness.ts";

const SECRET = "s3cr3tvalue";

async function cli(args: string[]): Promise<CliResult> {
  const harness = await createCliHarness();
  try {
    return await harness.run({ args });
  } finally {
    await harness.cleanup();
  }
}

function assertNamesFlagOnly(result: CliResult, secret: string): void {
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 2) throw new Error(`exit ${result.code}: ${output}`);
  if (output.includes(secret)) throw new Error(`value printed: ${output}`);
  if (!output.includes("Unknown option: --tokn")) {
    throw new Error(`flag not named: ${output}`);
  }
}

const commands: [string, string[]][] = [
  ["set", ["set"]],
  ["oauth", ["oauth", "ping"]],
  ["version", ["version"]],
  ["--version", ["--version"]],
  ["init", ["init", "owner/repo", "--ai=none"]],
  ["sync", ["sync", "owner/repo"]],
  ["remake", ["remake", "owner/repo"]],
  ["probe", ["probe", "owner/repo"]],
  ["review", ["review", "owner/repo", "1"]],
  ["estimate --org", ["estimate", "--org", "acme"]],
  ["add --org", ["add", "--org", "acme"]],
  ["clear", ["clear", "owner/repo"]],
  ["view", ["view", "owner/repo"]],
  ["login-link", ["login-link"]],
  ["uninstall", ["uninstall"]],
  ["rollback", ["rollback"]],
];

for (const [label, args] of commands) {
  test(`unknown option value: ${label} prints the flag name only`, async () => {
    assertNamesFlagOnly(await cli([...args, `--tokn=${SECRET}`]), SECRET);
  });
}

test("unknown option value: a value holding '=' is left out whole", async () => {
  const result = await cli(["set", "--tokn=abc123=def456"]);
  assertNamesFlagOnly(result, "abc123");
  assertNamesFlagOnly(result, "def456");
});

test("unknown option value: --json output leaves the value out too", async () => {
  assertNamesFlagOnly(
    await cli(["review", "owner/repo", "1", "--json", `--tokn=${SECRET}`]),
    SECRET,
  );
});

test("unknown option value: an option without '=' is printed as before", async () => {
  const result = await cli(["set", "--bogus"]);
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 2) throw new Error(`exit ${result.code}: ${output}`);
  if (!output.includes("Unknown option: --bogus")) throw new Error(output);
});
