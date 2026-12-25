import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const src = dirname(fileURLToPath(import.meta.url));
const root = dirname(src);

/** `from "x"`, `import "x"` and `import("x")`, type imports included. */
const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.[^"']+)["']/g;

const posix = (path: string) => relative(root, path).split(sep).join("/");

/** The imports of `file` that library code must not have. */
function forbidden(file: string, text: string): string[] {
  return [...text.matchAll(SPECIFIER)]
    .map((match) => match[1] ?? "")
    .filter((specifier) => {
      const target = posix(resolve(root, dirname(file), specifier));
      return (
        target === "src/cli/error.ts" || target.startsWith("src/cli/commands/")
      );
    });
}

test("the check sees every kind of import of the CLI", () => {
  const text = [
    'import { CliError } from "../cli/error.ts";',
    'export { runSet } from "../cli/commands/set.ts";',
    'const config = await import("../cli/commands/config.ts");',
    'type E = import("../cli/error.ts").CliError;',
    'import "../cli/commands/view.ts";',
    'import { die } from "../errors.ts";',
  ].join("\n");
  assert.equal(forbidden("src/ai/a.ts", text).length, 5);
});

test("library code does not import CLI errors or CLI commands", () => {
  const found: string[] = [];
  for (const folder of ["src", "ee"]) {
    for (const entry of readdirSync(join(root, folder), { recursive: true })) {
      const file = posix(join(root, folder, String(entry)));
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      if (file.startsWith("src/cli/")) continue;
      const text = readFileSync(join(root, file), "utf8");
      for (const specifier of forbidden(file, text)) {
        found.push(`${file} imports "${specifier}"`);
      }
    }
  }
  assert.deepEqual(
    found,
    [],
    `Library code must not import from the CLI (errors are in src/errors.ts):\n${found.join("\n")}`,
  );
});
