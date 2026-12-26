/** Stage one of a fork review, run for real with GitHub answered by a preload. */
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDirSync } from "../src/testing/runtime.ts";

const script = join(dirname(fileURLToPath(import.meta.url)), "fork_prepare.ts");

test("a fork pull request's files are saved without a model key", () => {
  const dir = tempDirSync();
  const event = join(dir, "event.json");
  const output = join(dir, "output");
  writeFileSync(
    event,
    JSON.stringify({
      repository: { full_name: "o/r" },
      pull_request: {
        number: 7,
        head: { sha: "abc", repo: { full_name: "someone/r" } },
      },
    }),
  );
  const preload = join(dir, "github.mjs");
  writeFileSync(
    preload,
    `globalThis.fetch = async (url) => {
  if (!url.startsWith("https://api.github.com/repos/o/r/pulls/7/files?")) {
    throw new Error(url);
  }
  return Response.json([{ filename: "a.ts", patch: "+1", extra: 1 }]);
};\n`,
  );
  const result = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(preload).href, script, join(dir, "out")],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        SYSTEMROOT: process.env.SYSTEMROOT ?? "",
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
      },
    },
  );
  if (result.status !== 0) throw new Error(result.stderr);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  if (read("out/pull.json") !== '{"number":7,"headSha":"abc"}') {
    throw new Error(read("out/pull.json"));
  }
  if (read("out/files.json") !== '[{"filename":"a.ts","patch":"+1"}]') {
    throw new Error(read("out/files.json"));
  }
  if (read("output") !== "prepared=true\n") throw new Error(read("output"));
});
