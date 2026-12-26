/** `extension` reports an unknown subcommand itself, so it needs its own check
 * that a mistyped flag given there is named without its value. */
import { test } from "node:test";
import { createCliHarness } from "../testing/cli_harness.ts";

test("unknown option value: extension prints the flag name only", async () => {
  const harness = await createCliHarness();
  try {
    const result = await harness.run({
      args: ["extension", "--tokn=s3cr3tvalue"],
    });
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 2) throw new Error(`exit ${result.code}: ${output}`);
    if (output.includes("s3cr3tvalue")) throw new Error(output);
    if (!output.includes("Unknown extension subcommand: --tokn.")) {
      throw new Error(output);
    }
  } finally {
    await harness.cleanup();
  }
});
