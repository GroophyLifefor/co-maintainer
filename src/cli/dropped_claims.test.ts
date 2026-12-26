/** `init` and `sync` say how many claims the identifier and path checks
 * dropped. A guide built from fewer claims than the model gave must not look
 * complete. These run the real CLI.
 */
import { test } from "node:test";
import {
  createCliHarness,
  writeHarnessConfig,
} from "../testing/cli_harness.ts";
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const claim = (text: string) => ({
  sectionKey: "tests",
  claim: text,
  scope: "current",
  confidence: "high",
});

/** Two claims that pass and three that name things the repository lacks. */
const ANSWER = JSON.stringify([
  claim("Behavior changes need a matching test."),
  claim("Keep every test independent of the others."),
  claim("Call `zzzMissingHelper` before each test."),
  claim("Put new fixtures under zzz-nowhere/fixtures."),
  claim("Update `zzz-nowhere/setup.ts` with each new test."),
]);

/** Every number in the document under a key path that says "drop". */
function droppedNumbers(value: unknown, path = ""): number[] {
  if (typeof value === "number") return /drop/i.test(path) ? [value] : [];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    droppedNumbers(item, `${path}.${key}`),
  );
}

/** One line has to say both: 3 dropped, and how many were kept, which is
 * either the 2 claims that passed or the run's fact total. */
function checkPrinted(output: string, facts: number[]): void {
  const lines = output.split("\n").filter((line) => /drop/i.test(line));
  const said = lines.some((line) => {
    const numbers = (line.match(/\b\d+\b/g) ?? []).map(Number);
    return (
      /kept/i.test(line) &&
      numbers.includes(3) &&
      facts.some((count) => numbers.includes(count))
    );
  });
  if (!said) {
    throw new Error(`no line says 3 claims dropped and how many kept:
${output}`);
  }
}

test("init and sync report the claims the checks dropped", async () => {
  const harness = await createCliHarness();
  const server = await startFakeOpenRouter("success", {
    chatContent: (prompt) => {
      if (prompt.includes("FILES:")) return ANSWER;
      return prompt.includes("JSON array")
        ? "[]"
        : "## Section\n\n- Follow the repository convention.\n";
    },
  });
  try {
    await writeHarnessConfig(`${harness.home}/config/config.json`, {
      auth: "gh",
      ai: "openrouter",
      token: "fake-key",
      lowModel: "fake/model",
      highModel: "fake/model",
    });
    const run = async (args: string[]) => {
      const result = await harness.run({
        args,
        openrouterUrl: server.url,
        env: { CM_FAKE_AI: undefined, CM_FAKE_REVIEW_FILE: undefined },
      });
      if (result.code !== 0) {
        throw new Error(`${args[0]} exited ${result.code}: ${result.stderr}`);
      }
      return result;
    };
    let total = 0;
    for (const command of ["init", "sync"]) {
      const result = await run([
        command,
        "fixture/repo",
        "--include-codebase",
        "--json",
      ]);
      const json = JSON.parse(result.stdout) as { facts: number };
      total = json.facts;
      const dropped = droppedNumbers(json);
      if (!dropped.includes(3)) {
        throw new Error(`${command} JSON has no dropped count of 3:
${result.stdout}`);
      }
      checkPrinted(result.stderr, [2, total]);
    }
    const plain = await run(["sync", "fixture/repo", "--include-codebase"]);
    checkPrinted(`${plain.stdout}\n${plain.stderr}`, [2, total]);
  } finally {
    await server.close();
    await harness.cleanup();
  }
});
