/** Production filesystem, env and process helpers over `node:*`.
 *
 * Every platform difference lives in this one file: `"windows"` vs `"win32"`,
 * and a missing file read as `ENOENT`.
 */
import {
  chmod as fsChmod,
  lstat as fsLstat,
  mkdir as fsMkdir,
  mkdtemp as fsMkdtemp,
  open as fsOpen,
  readFile as fsReadFile,
  readdir,
  readlink as fsReadLink,
  rename as fsRename,
  rmdir as fsRmdir,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import {
  mkdirSync as fsMkdirSync,
  mkdtempSync as fsMkdtempSync,
  readFileSync as fsReadFileSync,
  rmSync as fsRmSync,
  statSync as fsStatSync,
  writeFileSync as fsWriteFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function isWindows(): boolean {
  return process.platform === "win32";
}

// Windows only: keep the current working directory out of the executable search
// path, so a `git.cmd` / `gh.exe` committed in a reviewed repository cannot run
// in place of the real tool. Set once at module load, before any child spawn,
// and inherited by every child process we start.
if (isWindows() && !process.env.NoDefaultCurrentDirectoryInExePath) {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

export type Platform = "windows" | "darwin" | "linux";

/** The current OS in the vocabulary the config paths use
 * (`"windows"`, not Node's `"win32"`). */
export function currentPlatform(): Platform {
  return isWindows()
    ? "windows"
    : process.platform === "darwin"
      ? "darwin"
      : "linux";
}

/** A missing path: Node's `ENOENT`, plus `ENOTDIR` (a parent is a file). */
export function isNotFound(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// ---------------------------------------------------------------- environment

/** An empty value counts as unset everywhere: a CI secret that did not
 * resolve arrives as "", and it must fall through to the saved config
 * instead of hiding it. */
export function getEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === "" ? undefined : value;
}

export function setEnv(name: string, value: string): void {
  process.env[name] = value;
}

export function deleteEnv(name: string): void {
  delete process.env[name];
}

export function envToObject(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// ------------------------------------------------------------------- sync fs

export function readTextFileSync(path: string | URL): string {
  return fsReadFileSync(path, "utf8");
}

export function writeTextFileSync(path: string | URL, text: string): void {
  fsWriteFileSync(path, text);
}

export function mkdirSync(
  path: string | URL,
  options?: { recursive?: boolean },
): void {
  fsMkdirSync(path, { recursive: options?.recursive ?? false });
}

export function removeSync(
  path: string | URL,
  options?: { recursive?: boolean },
): void {
  fsRmSync(path, { recursive: options?.recursive ?? false, force: false });
}

export function statSync(path: string | URL): Stats {
  return fsStatSync(path);
}

// ------------------------------------------------------------------ async fs

export function readTextFile(path: string | URL): Promise<string> {
  return fsReadFile(path, "utf8");
}

/** A text file read up to `maxBytes`. `cut` is true when the file is longer,
 * and then `text` holds only the first `maxBytes`. */
export async function readTextFileCapped(
  path: string | URL,
  maxBytes: number,
): Promise<{ text: string; cut: boolean }> {
  const file = await fsOpen(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        size,
        buffer.length - size,
        null,
      );
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    const cut = size > maxBytes;
    return {
      text: buffer.subarray(0, Math.min(size, maxBytes)).toString("utf8"),
      cut,
    };
  } finally {
    await file.close();
  }
}

export function readFile(path: string | URL): Promise<Uint8Array> {
  return fsReadFile(path);
}

export function writeTextFile(
  path: string | URL,
  text: string,
  options?: { mode?: number; flag?: string },
): Promise<void> {
  return fsWriteFile(path, text, options);
}

export function writeFile(
  path: string | URL,
  data: Uint8Array | string,
): Promise<void> {
  return fsWriteFile(path, data);
}

export function mkdir(
  path: string | URL,
  options?: { recursive?: boolean },
): Promise<void> {
  return fsMkdir(path, { recursive: options?.recursive ?? false }).then(
    () => {},
  );
}

export function remove(
  path: string | URL,
  options?: { recursive?: boolean },
): Promise<void> {
  return fsRm(path, { recursive: options?.recursive ?? false, force: false });
}

/** Removes an empty directory only. Unlike `remove`, a non-empty directory
 * fails, which is what callers that prune parents after deleting files want. */
export function rmdir(path: string | URL): Promise<void> {
  return fsRmdir(path);
}

export function stat(path: string | URL): Promise<Stats> {
  return fsStat(path);
}

export function lstat(path: string | URL): Promise<Stats> {
  return fsLstat(path);
}

export function readLink(path: string | URL): Promise<string> {
  return fsReadLink(path);
}

export function rename(from: string, to: string): Promise<void> {
  return fsRename(from, to);
}

export function chmod(path: string, mode: number): Promise<void> {
  return fsChmod(path, mode);
}

export function makeTempDir(options?: { prefix?: string }): Promise<string> {
  return fsMkdtemp(join(tmpdir(), options?.prefix ?? "cm-"));
}

export function makeTempDirSync(options?: { prefix?: string }): string {
  return fsMkdtempSync(join(tmpdir(), options?.prefix ?? "cm-"));
}

/** A uniquely named temp file (created empty), directly in the temp dir.
 *
 * `wx` fails on collision instead of truncating an existing file, so the retry
 * loop preserves `mkdtemp`'s uniqueness without leaving a directory behind,
 * callers only ever delete the returned file. */
export async function makeTempFile(options?: {
  prefix?: string;
  suffix?: string;
}): Promise<string> {
  const prefix = options?.prefix ?? "cm-";
  const suffix = options?.suffix ?? "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const path = join(tmpdir(), `${prefix}${crypto.randomUUID()}${suffix}`);
    try {
      await fsWriteFile(path, "", { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`could not create a temp file with prefix ${prefix}`);
}

export type DirEntry = {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
};

export async function* readDir(dir: string | URL): AsyncGenerator<DirEntry> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    yield {
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
      isSymlink: entry.isSymbolicLink(),
    };
  }
}

// ------------------------------------------------------------------- process

export type CommandOptions = {
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: "piped";
  stdout?: "piped";
  stderr?: "piped";
  /** Windows runs `.cmd`/shell builtins only through a shell. */
  shell?: boolean;
};

export type CommandOutput = {
  success: boolean;
  code: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
};

function baseSpawnOptions(options: CommandOptions) {
  return {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv | undefined,
    shell: options.shell ?? false,
  };
}

function collect(
  child: ChildProcess,
  maxStdoutBytes?: number,
): Promise<CommandOutput & { cut?: boolean }> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let cut = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (cut) return;
      stdout.push(chunk);
      size += chunk.length;
      // Past the limit the rest is not wanted: stop the process instead of
      // holding all of its output.
      if (maxStdoutBytes !== undefined && size > maxStdoutBytes) {
        cut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        success: code === 0 || cut,
        code: cut ? 0 : (code ?? 1),
        stdout: new Uint8Array(Buffer.concat(stdout)),
        stderr: new Uint8Array(Buffer.concat(stderr)),
        ...(cut ? { cut: true } : {}),
      });
    });
  });
}

/** Runs a command to completion, captures both streams, and never throws on a
 * non-zero exit. */
export function commandOutput(
  command: string,
  options: CommandOptions = {},
): Promise<CommandOutput> {
  const child = spawn(command, options.args ?? [], {
    ...baseSpawnOptions(options),
    stdio: ["ignore", "pipe", "pipe"],
  });
  return collect(child);
}

/** Spawns a command and writes to its stdin: used by the `gh` client
 * to pass a JSON body with `--input -`. */
export function commandWithInput(
  command: string,
  options: CommandOptions,
  input: string,
): Promise<CommandOutput> {
  const child = spawn(command, options.args ?? [], {
    ...baseSpawnOptions(options),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin?.end(input);
  return collect(child);
}

/** A process whose three streams stay open, for a conversation over stdin
 * and stdout such as an MCP server. `commandWithInput` writes once and closes
 * stdin, which ends that conversation. The caller ends stdin and kills the
 * process itself. */
export function commandPipe(
  command: string,
  options: CommandOptions = {},
): ChildProcess {
  return spawn(command, options.args ?? [], {
    ...baseSpawnOptions(options),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** How long the pipes may stay open after a tree is killed. A process that
 * left the group (`setsid`, a daemon), or on Windows one whose parent is
 * already gone, cannot be reached, so its pipes are closed from this side. */
const DRAIN_AFTER_KILL_MS = 1_000;

function killTree(pid: number): void {
  if (isWindows()) {
    // Windows has no process groups to signal. taskkill /T walks the tree.
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

// A child in its own process group no longer gets the terminal's Ctrl-C, so
// co-maintainer ends the running groups itself when it exits or dies.
const liveGroups = new Set<number>();
const END_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function killLiveGroups(): void {
  for (const pid of liveGroups) killTree(pid);
}

/** With another listener on the signal, that one decides how to shut down
 * (`serve` waits for its jobs). With none, the signal would have ended the
 * process, so the groups are killed and it is sent again. */
function onEndSignal(signal: NodeJS.Signals): void {
  if (process.listenerCount(signal) > 1) return;
  killLiveGroups();
  unhookEnd();
  process.kill(process.pid, signal);
}

function unhookEnd(): void {
  process.removeListener("exit", killLiveGroups);
  for (const signal of END_SIGNALS) {
    process.removeListener(signal, onEndSignal);
  }
}

function trackGroup(pid: number): void {
  if (liveGroups.size === 0) {
    process.on("exit", killLiveGroups);
    // First in line: a listener that removes itself when it runs must still
    // be counted.
    for (const signal of END_SIGNALS) {
      process.prependListener(signal, onEndSignal);
    }
  }
  liveGroups.add(pid);
}

function untrackGroup(pid: number): void {
  if (liveGroups.delete(pid) && liveGroups.size === 0) unhookEnd();
}

/** A spawned process that can be killed on timeout. */
export function commandSpawn(
  command: string,
  options: CommandOptions & {
    /** `kill` stops the process and everything it started, not only the
     * direct child. It is always a hard kill. */
    tree?: boolean;
  } = {},
): {
  kill: (signal?: NodeJS.Signals) => void;
  /** With `maxStdoutBytes`, the process is stopped once its output passes
   * that size, and the result says `cut`. */
  output: (
    maxStdoutBytes?: number,
  ) => Promise<CommandOutput & { cut?: boolean }>;
} {
  const child = spawn(command, options.args ?? [], {
    ...baseSpawnOptions(options),
    stdio: [options.stdin === "piped" ? "pipe" : "ignore", "pipe", "pipe"],
    detached: options.tree === true && !isWindows(),
  });
  const group = options.tree && !isWindows() ? child.pid : undefined;
  if (group !== undefined) {
    trackGroup(group);
    child.once("close", () => untrackGroup(group));
  }
  let drain: NodeJS.Timeout | undefined;
  child.once("close", () => clearTimeout(drain));
  return {
    kill: (signal: NodeJS.Signals = "SIGTERM") => {
      if (options.tree) {
        if (child.pid !== undefined) killTree(child.pid);
        drain = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, DRAIN_AFTER_KILL_MS);
        return;
      }
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    },
    output: (maxStdoutBytes?: number) => collect(child, maxStdoutBytes),
  };
}

/** Whether `pid` names a live process.
 *
 * Windows: `process.kill(pid, 0)` is unreliable (Node emulates signals and
 * would terminate the target), so `tasklist` answers without touching it.
 * POSIX: signal 0 checks existence without delivering, `ESRCH` means dead,
 * while `EPERM` (or anything else) means it exists but is not ours, assume
 * alive rather than risk two writers on the same database. */
/** Decides Windows PID liveness from a `tasklist` invocation. A matching row is
 * CSV and starts with the quoted image name. The "no tasks" notice is prose, so
 * the distinction is locale-independent. A spawn failure or an empty body is
 * indeterminate and reports alive: refusing to start beats letting a second
 * writer take over a live lock. */
export function livenessFromTasklist(result: {
  error?: unknown;
  stdout?: string | null;
}): boolean {
  if (result.error) return true;
  const out = (result.stdout ?? "").trim();
  if (out === "") return true;
  return out.startsWith('"');
}

export function isProcessAlive(pid: number): boolean {
  if (isWindows()) {
    const result = spawnSync(
      "tasklist",
      ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
      {
        encoding: "utf8",
      },
    );
    return livenessFromTasklist(result);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}
