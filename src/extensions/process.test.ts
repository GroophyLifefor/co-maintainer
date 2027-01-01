/** One run of a command: a child that holds the pipes open, in the group or
 * out of it, never holds the run open, and the shell's arguments. */
import { test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";
import { tempDirSync, readTextFile } from "../testing/runtime.ts";
import { isProcessAlive } from "../util/runtime.ts";
import { runCommandOnce, shellArgs, SPLIT_MARKER } from "./process.ts";

test("on Windows the command is wrapped in one more pair of quotes for cmd /s", () => {
  const command = `"C:\\Program Files\\nodejs\\node.exe" C:\\qa\\x.mjs "C:\\cm\\details.json" --json`;
  const [, args] = shellArgs(command, true);
  if (args.join(" ") !== `/d /s /c "${command}"`)
    throw new Error(args.join(" "));
  // cmd /s removes exactly the first and the last quote of what follows /c.
  const seen = args[3]!.slice(1, -1);
  if (seen !== command) throw new Error(seen);
  const [shell, posix] = shellArgs(command, false);
  if (shell !== "/bin/sh" || posix[1] !== command) throw new Error("posix");
});

const posixOnly = { skip: process.platform === "win32" };

test(
  "running an extension adds no signal listener, so serve's own shutdown decides",
  posixOnly,
  async () => {
    const before = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) =>
      process.listenerCount(signal),
    );
    await runCommandOnce({ command: "true", timeoutMs: 5_000 });
    const after = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) =>
      process.listenerCount(signal),
    );
    if (before.join() !== after.join()) {
      throw new Error(`${before} became ${after}`);
    }
  },
);
const OK = `{"schemaVersion":1,"name":"p","status":"ok","verdict":"comment"}`;

test(
  "a child that leaves the group and keeps stdout does not hold the run open",
  posixOnly,
  async () => {
    const started = performance.now();
    const outcome = await runCommandOnce({
      command: `setsid sleep 30 & echo '${OK}'`,
      timeoutMs: 20_000,
      killGraceMs: 200,
    });
    const took = performance.now() - started;
    if (took > 5_000) throw new Error(`took ${Math.round(took)} ms`);
    if (outcome.timedOut || outcome.exitCode !== 0) {
      throw new Error(JSON.stringify(outcome));
    }
    if (outcome.stdout.trim() !== OK) throw new Error(outcome.stdout);
  },
);

test(
  "a detached child cannot stretch a timeout either",
  posixOnly,
  async () => {
    const started = performance.now();
    const outcome = await runCommandOnce({
      command: "setsid sleep 30 & sleep 30",
      timeoutMs: 300,
      killGraceMs: 200,
    });
    const took = performance.now() - started;
    if (took > 5_000) throw new Error(`took ${Math.round(took)} ms`);
    if (!outcome.timedOut) throw new Error(JSON.stringify(outcome));
  },
);

test(
  "a background child still in the group does not cost the response",
  posixOnly,
  async () => {
    const dir = tempDirSync();
    const started = performance.now();
    const outcome = await runCommandOnce({
      // punctuation: code, a shell command line that the test runs
      command: `sleep 30 & echo $! > '${dir}/pid'; echo '${OK}'`,
      timeoutMs: 20_000,
      killGraceMs: 200,
    });
    const took = performance.now() - started;
    if (took > 5_000) throw new Error(`took ${Math.round(took)} ms`);
    if (outcome.timedOut || outcome.stdout.trim() !== OK) {
      throw new Error(JSON.stringify(outcome));
    }
    const pid = Number((await readTextFile(`${dir}/pid`)).trim());
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (isProcessAlive(pid)) throw new Error(`leftover ${pid} still runs`);
  },
);

/** What a run resolves to when the shell never starts. */
const failedStart = (message: string) => ({
  exitCode: null,
  signal: null,
  stdout: "",
  details: "",
  timedOut: false,
  canceled: false,
  stdoutTooLarge: false,
  spawnError: message,
});

test("a shell line spawn refuses resolves as a failed start", async () => {
  const outcome = await runCommandOnce({ command: "a\0b", timeoutMs: 5_000 });
  const message = outcome.spawnError ?? "";
  if (!message.includes("null bytes")) throw new Error(message);
  deepStrictEqual(outcome, failedStart(message));
});

test(
  "a working folder that is not there is reported with the exit line",
  posixOnly,
  async () => {
    const outcome = await runCommandOnce({
      command: "true",
      cwd: `${import.meta.dirname}/no-such-folder`,
      timeoutMs: 5_000,
    });
    const message = outcome.spawnError ?? "";
    if (!message.includes("ENOENT")) throw new Error(message);
    deepStrictEqual(outcome, {
      ...failedStart(message),
      details: `could not start: ${message}`,
    });
  },
);

test(
  "the exit code, stdout and stderr end up in the result",
  posixOnly,
  async () => {
    const outcome = await runCommandOnce({
      // punctuation: code, a shell command line that the test runs
      command: "echo out; sleep 0.2; echo err >&2; exit 3",
      timeoutMs: 5_000,
    });
    deepStrictEqual(outcome, {
      exitCode: 3,
      signal: null,
      stdout: "out\n",
      details: "exit code: 3\nout\nerr\n",
      timedOut: false,
      canceled: false,
      stdoutTooLarge: false,
    });
  },
);

test(
  "a group that ignores SIGTERM is killed after the grace time",
  posixOnly,
  async () => {
    const outcome = await runCommandOnce({
      // punctuation: code, a shell command line that the test runs
      command: "trap '' TERM; sleep 30",
      timeoutMs: 200,
      killGraceMs: 200,
    });
    deepStrictEqual(outcome, {
      exitCode: null,
      signal: "SIGKILL",
      stdout: "",
      details: "exit: killed by SIGKILL",
      timedOut: true,
      canceled: false,
      stdoutTooLarge: false,
    });
  },
);

test(
  "an abort, before the run or during it, stops the group",
  posixOnly,
  async () => {
    const during = new AbortController();
    setTimeout(() => during.abort(), 200);
    for (const signal of [AbortSignal.abort(), during.signal]) {
      const outcome = await runCommandOnce({
        command: "sleep 30",
        timeoutMs: 20_000,
        signal,
      });
      deepStrictEqual(outcome, {
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        details: "exit: killed by SIGTERM",
        timedOut: false,
        canceled: true,
        stdoutTooLarge: false,
      });
    }
  },
);

test(
  "stdout past the size limit is marked and no longer collected",
  posixOnly,
  async () => {
    const limit = 16 * 1024 * 1024;
    const outcome = await runCommandOnce({
      command: `head -c ${limit + 1024 * 1024} /dev/zero`,
      timeoutMs: 20_000,
    });
    if (!outcome.stdoutTooLarge || outcome.exitCode !== 0) {
      throw new Error(`${outcome.stdoutTooLarge} ${outcome.exitCode}`);
    }
    if (outcome.stdout.length > limit) {
      throw new Error(`kept ${outcome.stdout.length}`);
    }
    if (!outcome.details.includes(SPLIT_MARKER)) throw new Error("no marker");
  },
);
