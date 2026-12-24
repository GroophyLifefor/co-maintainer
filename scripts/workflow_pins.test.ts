import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);
const workflows = readdirSync(directory)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({
    name,
    text: readFileSync(directory + name, "utf8").replaceAll("\r\n", "\n"),
  }));

test("every workflow starts from a read-only token", () => {
  for (const { name, text } of workflows) {
    assert.match(text, /^permissions:\n {2}contents: read\n(?! )/m, name);
  }
});

test("every action is pinned to a full commit, with its tag as a comment", () => {
  for (const { name, text } of workflows) {
    for (const [line, target] of text.matchAll(
      /^\s*(?:- )?uses:\s*(\S+).*$/gm,
    )) {
      // `uses: ./` is the action of this very checkout.
      if (target?.startsWith("./")) continue;
      assert.match(
        line,
        /uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/,
        `${name}: ${line.trim()}`,
      );
    }
  }
});
