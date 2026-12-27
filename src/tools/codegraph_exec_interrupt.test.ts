import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

async function isRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat !== "" && !/\) [ZX] /.test(stat);
}

// The child runs in its own process group, out of reach of the terminal's
// Ctrl-C, so the caller has to stop it when the signal ends the caller.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(
    `${signal} on the caller also stops a running codegraph call`,
    { skip: process.platform === "win32" },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cm-codegraph-signal-"));
      const pidFile = join(dir, "pid");
      let pid = 0;
      let caller: ChildProcess | undefined;
      let exited: Promise<NodeJS.Signals | null> | undefined;
      try {
        const binary = join(dir, "fake.cjs");
        await writeFile(
          binary,
          `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setTimeout(() => {}, 30000)
`,
        );
        await chmod(binary, 0o755);
        const exec = new URL("./codegraph_exec.ts", import.meta.url).href;
        caller = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `await (await import(${JSON.stringify(exec)})).execCodegraph(${JSON.stringify(binary)}, ["query"], ${JSON.stringify(dir)})`,
          ],
          { stdio: "ignore" },
        );
        const running = caller;
        exited = new Promise((resolve) =>
          running.once("close", (_code, by) => resolve(by)),
        );
        for (let i = 0; i < 200 && !pid; i++) {
          await sleep(50);
          pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
        }
        assert.ok(pid, "the fake did not start");
        caller.kill(signal);
        assert.equal(await exited, signal);
        for (let i = 0; i < 20 && (await isRunning(pid)); i++) await sleep(50);
        assert.equal(await isRunning(pid), false, "codegraph still running");
      } finally {
        caller?.kill("SIGKILL");
        await exited;
        if (pid && (await isRunning(pid))) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // It ended between the check and the signal.
          }
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}
