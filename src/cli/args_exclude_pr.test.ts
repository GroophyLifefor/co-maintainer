/** `--exclude-pr` on `init`: parsed into sorted numbers, checked, listed in
 * init's help, and not taken by any other command. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, setCliInteractive } from "./args.ts";
import {
  renderCommandHelp,
  unknownOptionMessage,
} from "./commands/registry.ts";
import { writeUserConfig } from "../config.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";

async function withConfig(fn: () => Promise<void>): Promise<void> {
  setCliInteractive(false);
  await withIsolatedHome(async () => {
    await writeUserConfig({
      ai: "openrouter",
      token: "fake",
      lowModel: "low/model",
      highModel: "high/model",
    });
    await fn();
  });
}

async function exitCode(fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
    return 0;
  } catch (thrown) {
    return (thrown as { exitCode?: number }).exitCode ?? 3;
  }
}

test("init takes --exclude-pr as sorted, unique numbers, and leaves it unset without the flag", async () => {
  await withConfig(async () => {
    const init = await parseArgs([
      "init",
      "owner/repo",
      "--exclude-pr=40, 12,40",
    ]);
    assert.deepEqual(init.excludePrs, [12, 40]);
    const plain = await parseArgs(["init", "owner/repo"]);
    assert.equal(plain.excludePrs, undefined);
  });
});

test("a value that is not a list of pull request numbers exits 2", async () => {
  await withConfig(async () => {
    for (const value of ["", "abc", "12,x", "0", "-3", "1.5", ","]) {
      assert.equal(
        await exitCode(() =>
          parseArgs(["init", "owner/repo", `--exclude-pr=${value}`]),
        ),
        2,
        value,
      );
    }
  });
});

test("only init lists and takes --exclude-pr", async () => {
  await withConfig(async () => {
    assert.match(renderCommandHelp("init") ?? "", /--exclude-pr=N,N,\.\.\./);
    assert.doesNotMatch(renderCommandHelp("sync") ?? "", /--exclude-pr/);
    await assert.rejects(parseArgs(["sync", "owner/repo", "--exclude-pr=1"]), {
      message: unknownOptionMessage("--exclude-pr=1", "sync"),
    });
  });
});
