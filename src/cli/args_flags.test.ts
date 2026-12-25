import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { isolateTestFile } from "../testing/locations.ts";
import { parseArgs, PARSED_COMMANDS, setCliInteractive } from "./args.ts";
import { findCommand, unknownOptionMessage } from "./commands/registry.ts";
import { makeTempDir, remove, writeTextFile } from "../util/runtime.ts";

isolateTestFile();

/** The arguments before the flags: the organisation or the repository. */
const target = (command: string) =>
  command === "estimate" || command === "add"
    ? [command, "--org=acme"]
    : [command, "owner/repo"];

test("parseArgs takes every flag the registry lists and no other", async () => {
  const dir = await makeTempDir();
  try {
    // `--env` loads the file before the flags are checked, so it has to exist.
    const envFile = join(dir, "empty.env");
    await writeTextFile(envFile, "");
    setCliInteractive(false);
    for (const command of PARSED_COMMANDS) {
      const flags = findCommand(command)!.groups.flatMap(
        (group) => group.flags,
      );
      for (const { name, value } of flags) {
        const given = name === "env" ? envFile : "1";
        const arg = value === undefined ? `--${name}` : `--${name}=${given}`;
        // Parsing may still fail on the value or on a missing one.
        const message = await parseArgs([...target(command), arg]).then(
          () => "",
          (error: Error) => error.message,
        );
        assert.doesNotMatch(message, /^Unknown option/, `${command} ${arg}`);
      }
      for (const arg of ["--made-up", "--codegraph"]) {
        await assert.rejects(parseArgs([...target(command), arg]), {
          message: unknownOptionMessage(arg, command),
        });
      }
    }
    assert.equal(
      unknownOptionMessage("--codegraph", "init"),
      "Unknown option: --codegraph",
    );
  } finally {
    setCliInteractive(true);
    await remove(dir, { recursive: true });
  }
});
