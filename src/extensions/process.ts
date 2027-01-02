/** Runs one extension command once.
 *
 * The command is the user's own shell line, so it runs through a shell. It
 * starts with an empty environment: co-maintainer's tokens and keys live in
 * its environment and config, and none of them may reach a third-party
 * command. The command sets what it needs itself, `HOME=... node ...`.
 *
 * It runs in its own process group so a timeout or a cancel reaches every
 * process it started, not only the shell: SIGTERM to the group, then SIGKILL
 * once the grace period is over. */
import { spawn, spawnSync } from "node:child_process";
import { getEnv, isWindows } from "../util/runtime.ts";

/** How long a process group gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 30_000;

/** Half of the 128 KB of output kept for a failure's details. */
const DETAIL_HALF_BYTES = 64 * 1024;

/** stdout is read whole as one JSON document. Past this it is not a response
 * anyone meant to send. */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export const SPLIT_MARKER =
  "\n[... output cut here, the middle is left out ...]\n";

export type ProcessOutcome = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  /** stdout and stderr together, in arrival order, with the exit code.
   * At most 128 KB: the first 64 KB, a marker, the last 64 KB. */
  details: string;
  timedOut: boolean;
  canceled: boolean;
  stdoutTooLarge: boolean;
  spawnError?: string;
};

/** Keeps the first and the last 64 KB of a stream that may be any size. */
class HeadTail {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private total = 0;

  push(chunk: Buffer): void {
    this.total += chunk.length;
    let rest = chunk;
    if (this.headBytes < DETAIL_HALF_BYTES) {
      const room = DETAIL_HALF_BYTES - this.headBytes;
      this.head.push(rest.subarray(0, room));
      this.headBytes += Math.min(room, rest.length);
      rest = rest.subarray(room);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes - (this.tail[0]?.length ?? 0) >= DETAIL_HALF_BYTES) {
      this.tailBytes -= this.tail.shift()!.length;
    }
  }

  text(): string {
    const head = Buffer.concat(this.head).toString("utf8");
    let tail = Buffer.concat(this.tail);
    if (this.total <= DETAIL_HALF_BYTES * 2) {
      return head + tail.toString("utf8");
    }
    tail = tail.subarray(tail.length - DETAIL_HALF_BYTES);
    return head + SPLIT_MARKER + tail.toString("utf8");
  }
}

/** A path as one shell word. Only paths co-maintainer made are substituted,
 * but a config directory can hold a space (`Application Support`). */
export function shellQuote(value: string): string {
  if (isWindows()) return `"${value.replace(/"/g, '""')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const TEMPLATE_VARIABLES = [
  "details_path",
  "review_result_path",
  "diff_path",
] as const;

export type TemplateValues = Record<
  (typeof TEMPLATE_VARIABLES)[number],
  string
>;

/** Variables in a command that co-maintainer does not know. */
export function unknownVariables(command: string): string[] {
  const names = [...command.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map(
    (match) => match[1]!,
  );
  return names.filter(
    (name) => !(TEMPLATE_VARIABLES as readonly string[]).includes(name),
  );
}

/** Puts the run folder's paths into the command. Each value is quoted here, so
 * a template writes `{{details_path}}` bare, not inside its own quotes. */
export function substitute(command: string, values: TemplateValues): string {
  return command.replace(
    /\{\{\s*(details_path|review_result_path|diff_path)\s*\}\}/g,
    (_, name: keyof TemplateValues) => shellQuote(values[name]),
  );
}

/** The environment the command starts with. Empty on POSIX. Windows cannot
 * start a process at all without `SystemRoot`, so that one value is kept. */
function commandEnv(): Record<string, string> {
  if (!isWindows()) return {};
  const root = getEnv("SystemRoot");
  return root ? { SystemRoot: root } : {};
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (isWindows()) {
    // Windows has no process groups to signal. taskkill /T walks the tree.
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** Process groups still running. An extension runs in its own group, so a
 * Ctrl-C in the terminal, which signals the terminal's group, never reaches
 * it. co-maintainer exiting ends them. A signal is left alone: `serve` shuts
 * down gracefully on one and waits for its jobs, and an extension killed then
 * would be reported as failed instead of running again after the restart. */
const liveGroups = new Set<number>();
let exitHooked = false;

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const pid of liveGroups) killGroup(pid, "SIGKILL");
    liveGroups.clear();
  });
}

/** How long the pipes may stay open once the shell has exited. Whatever the
 * command left behind in its group is killed at that moment. A process that
 * left the group (`setsid`, a daemon) cannot be reached, so its pipes are
 * closed from this side after this window and the run ends with what it read. */
export const DRAIN_MS = 250;

/** The arguments the shell gets. On Windows, `cmd /s /c` strips the first
 * and the last quote of the line, so the command is wrapped in one more pair,
 * the way Node's own `shell: true` does. Without it, a command that starts
 * with a quoted path such as `"C:\Program Files\nodejs\node.exe"` breaks. */
export function shellArgs(
  command: string,
  windows: boolean = isWindows(),
): [string, string[]] {
  return windows
    ? [getEnv("ComSpec") ?? "cmd.exe", ["/d", "/s", "/c", `"${command}"`]]
    : ["/bin/sh", ["-c", command]];
}

/** What the steps of one run share. */
type RunState = {
  details: HeadTail;
  stdout: Buffer[];
  stdoutBytes: number;
  stdoutTooLarge: boolean;
  timedOut: boolean;
  canceled: boolean;
  settled: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  drainTimer?: ReturnType<typeof setTimeout>;
};

type Shell = ReturnType<typeof spawn>;

type Finish = (
  code: number | null,
  signal: string | null,
  spawnError?: string,
) => void;

/** Starts the shell in its own group. A `spawn` that throws is returned as
 * the outcome of the run. */
function startShell(
  command: string,
  cwd: string | undefined,
): { child: Shell } | { failed: ProcessOutcome } {
  const [shell, args] = shellArgs(command);
  let child: Shell;
  try {
    child = spawn(shell, args, {
      cwd: cwd || undefined,
      env: commandEnv(),
      detached: !isWindows(),
      windowsVerbatimArguments: isWindows(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return {
      failed: {
        exitCode: null,
        signal: null,
        stdout: "",
        details: "",
        timedOut: false,
        canceled: false,
        stdoutTooLarge: false,
        spawnError: error instanceof Error ? error.message : String(error),
      },
    };
  }
  if (child.pid !== undefined) {
    hookExit();
    liveGroups.add(child.pid);
  }
  return { child };
}

/** Stops the group: SIGTERM now, SIGKILL after the grace time. */
function groupStopper(
  state: RunState,
  pid: number | undefined,
  grace: number,
): () => void {
  return () => {
    if (pid === undefined || state.killTimer) return;
    killGroup(pid, "SIGTERM");
    state.killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), grace);
  };
}

/** Stops the run on its timeout or on an abort. Returns what undoes both. */
function watchTimeoutAndAbort(
  state: RunState,
  stop: () => void,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): () => void {
  const timer = setTimeout(() => {
    state.timedOut = true;
    stop();
  }, timeoutMs);
  const onAbort = () => {
    state.canceled = true;
    stop();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
}

/** Reads stdout up to its size limit, and both pipes into the details. */
function readPipes(state: RunState, child: Shell): void {
  child.stdout?.on("data", (chunk: Buffer) => {
    state.details.push(chunk);
    state.stdoutBytes += chunk.length;
    if (state.stdoutBytes > MAX_STDOUT_BYTES) {
      state.stdoutTooLarge = true;
      return;
    }
    state.stdout.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => state.details.push(chunk));
}

function buildOutcome(
  state: RunState,
  code: number | null,
  signal: string | null,
  spawnError: string | undefined,
): ProcessOutcome {
  const exit = spawnError
    ? `could not start: ${spawnError}`
    : signal
      ? `exit: killed by ${signal}`
      : `exit code: ${code}`;
  const output = state.details.text();
  return {
    exitCode: code,
    signal,
    stdout: Buffer.concat(state.stdout).toString("utf8"),
    details: output ? `${exit}\n${output}` : exit,
    timedOut: state.timedOut,
    canceled: state.canceled,
    stdoutTooLarge: state.stdoutTooLarge,
    ...(spawnError ? { spawnError } : {}),
  };
}

/** Ends the run once: clears the timers, closes the pipes and resolves. */
function finisher(
  state: RunState,
  child: Shell,
  unwatch: () => void,
  resolve: (outcome: ProcessOutcome) => void,
): Finish {
  return (code, signal, spawnError) => {
    if (state.settled) return;
    state.settled = true;
    if (child.pid !== undefined) liveGroups.delete(child.pid);
    unwatch();
    if (state.killTimer) clearTimeout(state.killTimer);
    if (state.drainTimer) clearTimeout(state.drainTimer);
    child.stdout?.destroy();
    child.stderr?.destroy();
    resolve(buildOutcome(state, code, signal, spawnError));
  };
}

/** Finishes on an error or on `close`. `close` waits for every holder of the
 * pipes. Once the shell itself has exited, what is left of its group is killed
 * and the pipes get a short window to drain, so a background child cannot hold
 * the run open. */
function watchExit(
  state: RunState,
  child: Shell,
  drain: number,
  finish: Finish,
): void {
  child.on("error", (error) => finish(null, null, error.message));
  child.on("close", (code, signal) => finish(code, signal));
  child.on("exit", (code, signal) => {
    if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
    state.drainTimer = setTimeout(() => finish(code, signal), drain);
  });
}

export function runCommandOnce(input: {
  command: string;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  killGraceMs?: number;
  drainMs?: number;
}): Promise<ProcessOutcome> {
  const grace = input.killGraceMs ?? KILL_GRACE_MS;
  const drain = input.drainMs ?? DRAIN_MS;
  return new Promise((resolve) => {
    const state: RunState = {
      details: new HeadTail(),
      stdout: [],
      stdoutBytes: 0,
      stdoutTooLarge: false,
      timedOut: false,
      canceled: false,
      settled: false,
    };
    const started = startShell(input.command, input.cwd);
    if ("failed" in started) {
      resolve(started.failed);
      return;
    }
    const { child } = started;
    const stop = groupStopper(state, child.pid, grace);
    const unwatch = watchTimeoutAndAbort(
      state,
      stop,
      input.timeoutMs,
      input.signal,
    );
    readPipes(state, child);
    const finish = finisher(state, child, unwatch, resolve);
    watchExit(state, child, drain, finish);
  });
}
