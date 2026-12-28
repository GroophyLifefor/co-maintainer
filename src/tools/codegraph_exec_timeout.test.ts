import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { execCodegraph } from "./codegraph_exec.ts";

const LIMIT_MS = 1_000;
const RETURN_WITHIN_MS = 3_000;
const WINDOWS = process.platform === "win32";

/** A fake codegraph on disk: `script` is its body, `pids` the file it lists
 * the processes of its tree in. */
async function withFake(
  script: string,
  run: (binary: string, dir: string, pids: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cm-codegraph-tree-"));
  const pids = join(dir, "pids");
  const main = join(dir, "fake.cjs");
  // codegraph only gets the allow-listed environment, so the path is written
  // into the script.
  const head = `#!/usr/bin/env node\nprocess.env.FAKE_PIDS = ${JSON.stringify(pids)}`;
  await writeFile(main, `${head}\n${script}`);
  await chmod(main, 0o755);
  let binary = main;
  if (WINDOWS) {
    binary = join(dir, "fake.cmd");
    await writeFile(binary, `@"${process.execPath}" "${main}" %*\r\n`);
  }
  try {
    await run(binary, dir, pids);
  } finally {
    for (const pid of await readPids(pids)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

/** Starts a child that sleeps 30 s and lists both processes. */
function treeScript(stdio: "inherit" | "ignore", parent: "waits" | "exits") {
  return `
const { spawn } = require("node:child_process")
const { writeFileSync } = require("node:fs")
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
  stdio: "${stdio}",
})
writeFileSync(process.env.FAKE_PIDS, process.pid + "\\n" + child.pid)
${parent === "exits" ? "child.unref()" : "setTimeout(() => {}, 30000)"}
`;
}

async function readPids(file: string): Promise<number[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map(Number);
}

async function isRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  // A killed process stays as a zombie until its new parent reaps it.
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat !== "" && !/\) [ZX] /.test(stat);
}

async function stillRunning(pids: number[]): Promise<number[]> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    const alive: number[] = [];
    for (const pid of pids) {
      if (await isRunning(pid)) alive.push(pid);
    }
    if (alive.length === 0 || Date.now() > deadline) return alive;
    await sleep(50);
  }
}

async function assertTreeStopped(script: string): Promise<void> {
  await withFake(script, async (binary, dir, pids) => {
    const started = Date.now();
    const result = await execCodegraph(binary, ["query", "x"], dir, {
      timeoutMs: LIMIT_MS,
    });
    const elapsed = Date.now() - started;

    const tree = await readPids(pids);
    assert.equal(tree.length, 2, "the fake did not start its child in time");
    assert.ok(elapsed < RETURN_WITHIN_MS, `returned after ${elapsed} ms`);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /timed out/);
    assert.deepEqual(await stillRunning(tree), [], "processes still running");
  });
}

test("a timed out call returns at the limit and stops the child's child", async () => {
  await assertTreeStopped(treeScript("inherit", "waits"));
});

test("a timed out call stops a child's child that holds no output pipe", async () => {
  await assertTreeStopped(treeScript("ignore", "waits"));
});

// taskkill /T cannot walk a tree from a parent that is already gone.
test(
  "a child that exited does not leave its own child holding the call",
  { skip: WINDOWS },
  async () => {
    await assertTreeStopped(treeScript("inherit", "exits"));
  },
);

for (const exitCode of [0, 3]) {
  test(`a call that ends in time returns its output and exit code ${exitCode}`, async () => {
    const script = `
process.stdout.write("out " + process.argv.slice(2).join(" "))
process.stderr.write("err")
process.exitCode = ${exitCode}
`;
    await withFake(script, async (binary, dir) => {
      const result = await execCodegraph(binary, ["query", "x"], dir, {
        timeoutMs: 20_000,
      });
      assert.deepEqual(result, {
        code: exitCode,
        stdout: "out query x",
        stderr: "err",
      });
    });
  });
}
