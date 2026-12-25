import { dirname } from "node:path";
import {
  isNotFound,
  isWindows,
  mkdir,
  readTextFile,
  remove,
  stat,
  writeTextFile,
} from "../util/runtime.ts";

/** How long a writer waits for another one to finish. */
const WAIT_MS = 5_000;
/** A lock this old was left by a process that died. A write takes
 * milliseconds. */
const STALE_MS = 30_000;
const RETRY_MS = 25;

/** Creates the file, or returns `false` when it already exists. */
async function createExclusive(path: string, text: string): Promise<boolean> {
  try {
    await writeTextFile(path, text, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "EEXIST") return false;
    // Windows answers EPERM while a just removed file is still closing.
    if (code === "EPERM" && isWindows()) return false;
    throw error;
  }
}

async function isStale(path: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs > STALE_MS;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Removes a stale lock. Only the holder of `<lock>.break` does it, and it
 * looks at the age again: two waiters that both saw the old lock must not
 * remove the new one the first of them has taken since. */
async function removeStaleLock(lock: string): Promise<void> {
  const breaker = `${lock}.break`;
  if (!(await createExclusive(breaker, ""))) {
    if (await isStale(breaker)) await remove(breaker).catch(() => {});
    return;
  }
  try {
    if (await isStale(lock)) await remove(lock);
  } finally {
    await remove(breaker).catch(() => {});
  }
}

/** Removes the lock if it is still ours. A lock of ours that has gone stale
 * (a process that stalled) is removed the way any stale one is, under
 * `<lock>.break`: removing it beside a waiter that is breaking it would let
 * that waiter delete the lock taken next. */
async function release(lock: string, owner: string): Promise<void> {
  try {
    if ((await readTextFile(lock)) !== owner) return;
    if (await isStale(lock)) await removeStaleLock(lock);
    else await remove(lock);
  } catch {
    // What is left behind goes stale. The result of the write stands.
  }
}

/** Runs `fn` while holding `<path>.lock`, so only one process at a time reads,
 * changes and writes `path`. Fails with `busyMessage` when the lock is not
 * free within 5 seconds. */
export async function withFileLock<T>(
  path: string,
  busyMessage: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = `${path}.lock`;
  const owner = crypto.randomUUID();
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  while (!(await createExclusive(lock, owner))) {
    if (await isStale(lock)) await removeStaleLock(lock);
    if (Date.now() >= deadline) throw new Error(busyMessage);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  try {
    return await fn();
  } finally {
    await release(lock, owner);
  }
}
