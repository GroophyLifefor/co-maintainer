/** Downgrade check.
 *
 *   npm run downgrade:check
 *
 * Proves a user can upgrade and then go back. It runs twice: with 0.4.13, and
 * with the newest release on npm below the version in package.json. In each run
 * the old release writes a config.json, a cache.db and an app.db, and the
 * branch's code upgrades them. What happens next depends on whether that
 * upgrade moved app.db's migration number:
 *
 * - It did: the upgrade took a backup first, `rollback` restores it (with
 *   config.json) and the old release runs against the restored directories. A
 *   release refuses an app.db newer than it knows, so the way back is the
 *   backup, not the old code opening the new database.
 * - It did not: no backup is taken, so there is nothing to roll back to, and
 *   the old release runs directly on the upgraded data.
 *
 * Either way the old release exits 0 on every step.
 *
 * POSIX only for the old release's `init`. 0.4.13 has no `gh` override (the
 * branch added `CM_GH_BIN` for exactly that reason) and Node cannot spawn a
 * `.cmd` through PATH without a shell, so on Windows that step is reported as a
 * skip instead of pretending to pass. The newer baseline is skipped there too.
 * CI runs this in its own ubuntu job.
 */
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import {
  chmod,
  commandSpawn,
  isWindows,
  makeTempDir,
  mkdir,
  remove,
  writeTextFile,
} from "../src/util/runtime.ts";
import { runtimeExecPath, runtimeRunArgs } from "../src/testing/runtime.ts";
import { startFakeOpenRouter } from "../src/testing/fake_openrouter.ts";
import { newestEarlierRelease } from "./downgrade_baseline.ts";

const FIRST_BASELINE = "0.4.13";
const PASSWORD = "downgrade-check-pass";
const REPO = "fixture/repo";
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const fakeGh = join(projectRoot, "src/testing/fake_gh/gh.mjs");

/** Locate `npm-cli.js` without a shell. `npx` is a shell script or `.cmd`, and
 * the argument-escaping and Windows-spawn problems that brings are why this
 * script runs the npm CLI on `process.execPath` instead. The layout differs:
 * the Windows installer puts npm under `nodejs/node_modules`, while
 * `actions/setup-node` puts it under the sibling `nodejs/lib`. */
function findNpmCli(): string {
  const binDir = dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    join(binDir, "node_modules/npm/bin/npm-cli.js"),
    join(binDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].filter((path): path is string => Boolean(path));
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error(
      `could not locate npm-cli.js. Tried:\n${candidates.join("\n")}`,
    );
  }
  return found;
}

const npmCli = findNpmCli();

type RunResult = { ok: boolean; code: number; stdout: string; stderr: string };

const steps: { step: string; ok: boolean; detail: string }[] = [];
const skips: string[] = [];

function record(step: string, ok: boolean, detail = ""): void {
  steps.push({ step, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${step}${detail ? ` · ${detail}` : ""}`);
}

function recordSkip(step: string, reason: string): void {
  skips.push(`${step} (${reason})`);
  console.log(`skip ${step} · ${reason}`);
}

async function run(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 180_000,
): Promise<RunResult> {
  const child = commandSpawn(command, {
    args,
    cwd: projectRoot,
    env,
    stdout: "piped",
    stderr: "piped",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    child.output(),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(undefined);
      }, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!result) return { ok: false, code: 124, stdout: "", stderr: "timed out" };
  return {
    ok: result.success,
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    try {
      // A bare `fetch` has no timeout, so a server that accepts the connection
      // and never answers would hang this poll forever. `AbortSignal.any`
      // gives each request its own 5s deadline while still ending the poll the
      // moment the child exits.
      if (
        (
          await fetch(url, {
            signal: AbortSignal.any(
              [signal, AbortSignal.timeout(5_000)].filter(
                (item): item is AbortSignal => item !== undefined,
              ),
            ),
          })
        ).status === 200
      ) {
        return true;
      }
    } catch {
      // not listening yet, aborted, or timed out
    }
    await sleep(200);
  }
  return false;
}

/** Starts `serve` via `command` + `prefixArgs`, waits for a healthy
 * `/api/health`, then stops it. `serve` only exits on a signal, so the kill
 * must come before the output is read. Output collection starts at spawn
 * because a child that crashes early would otherwise have closed before
 * `output()` attaches its listeners, and the await would never settle. */
async function serveAndStop(
  command: string,
  prefixArgs: string[],
  extraEnv: Record<string, string | undefined>,
): Promise<{ up: boolean; detail: string }> {
  const port = await freePort();
  const child = commandSpawn(command, {
    args: [...prefixArgs, "serve", `--port=${port}`, `--password=${PASSWORD}`],
    cwd: projectRoot,
    env: extraEnv,
    stdout: "piped",
    stderr: "piped",
  });
  const outputPromise = child.output().catch(() => undefined);
  // Aborting ends the health poll when the child exits first, so it does not
  // keep hitting a dead port behind the race.
  const healthAbort = new AbortController();
  // A crash must fail fast with its own stderr, not wait out the timeout.
  const outcome = await Promise.race([
    waitForHealth(
      `http://127.0.0.1:${port}/api/health`,
      90_000,
      healthAbort.signal,
    ).then((up) => (up ? "up" : "timeout")),
    outputPromise.then(() => "exited"),
  ]);
  healthAbort.abort();
  // Stop the server before waiting on its output. A healthy or timed-out
  // `serve` only exits on this signal, so awaiting `outputPromise` first would
  // hang the whole check. Only the "exited" branch already has it settled.
  child.kill("SIGTERM");
  const result = await outputPromise;
  if (outcome === "up") return { up: true, detail: "" };
  const stderr = result ? new TextDecoder().decode(result.stderr).trim() : "";
  const stdout = result ? new TextDecoder().decode(result.stdout).trim() : "";
  const tail = stderr || stdout;
  if (outcome === "exited" && stderr) {
    console.error(`--- serve stderr ---\n${stderr}`);
  }
  return {
    up: false,
    detail:
      outcome === "exited"
        ? `serve exited: ${tail.slice(0, 400)}`
        : `serve never became healthy. ${tail.slice(0, 400)}`,
  };
}

function sandboxEnv(sandbox: string): Record<string, string | undefined> {
  return {
    ...process.env,
    CM_CONFIG_PATH: join(sandbox, "config.json"),
    CM_REPOS_DIR: join(sandbox, "repos"),
    CM_APP_DB: join(sandbox, "app.db"),
    CM_CLONES_DIR: join(sandbox, "clones"),
    XDG_CONFIG_HOME: join(sandbox, "config"),
    XDG_CACHE_HOME: join(sandbox, "cache"),
    XDG_DATA_HOME: join(sandbox, "data"),
  };
}

/** Points a release with a `gh` override at the shared fake. */
function fakeGhEnv(): Record<string, string> {
  return { CM_GH_BIN: runtimeExecPath(), CM_GH_SCRIPT: fakeGh };
}

/** `init` against a local fake OpenRouter over `CM_OPENROUTER_URL`, so the
 * check stays offline and spends nothing. For releases that need a provider. */
async function initWithFakeAi(
  command: string,
  prefixArgs: string[],
  env: Record<string, string | undefined>,
): Promise<RunResult> {
  // An extraction call needs a JSON answer: a unit whose answer never parses
  // fails `init`.
  const fakeAi = await startFakeOpenRouter("success", {
    chatContent: (prompt) =>
      prompt.startsWith("Extract only repository-specific facts")
        ? "[]"
        : "## Findings\n\nNo actionable findings.\n",
  });
  try {
    return await run(
      command,
      [
        ...prefixArgs,
        "init",
        REPO,
        "--ai=openrouter",
        "--token=fake",
        "--auth=gh",
        "--include-codebase",
      ],
      {
        ...env,
        CM_OPENROUTER_URL: fakeAi.url,
        CM_FAKE_AI: "1",
        ...fakeGhEnv(),
      },
    );
  } finally {
    await fakeAi.close();
  }
}

/** app.db's migration number, the one `openAppDb` moves. */
function appDbMigration(path: string): number {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(database.prepare("PRAGMA user_version").get()?.user_version);
  } finally {
    database.close();
  }
}

/** What the steps of one upgrade and way back share. */
type CheckRun = {
  oldVersion: string;
  sandbox: string;
  env: Record<string, string | undefined>;
  pathWithFakeGh: string;
};

/** Step 1: the published release writes the state that gets upgraded. Returns
 * the old release's entry point and the config.json it left. */
async function writeStateWithOldRelease({
  oldVersion,
  sandbox,
  env,
  pathWithFakeGh,
}: CheckRun): Promise<{ oldEntry: string; configBefore: string }> {
  // Install into a fixed prefix and launch `dist/main.js` on this Node, not
  // through `npx`: `npx` is a `.cmd` (unspawnable without a shell) and on
  // Windows it also spawns the CLI as a detached grandchild, so killing the
  // wrapper would leave `serve` listening and hang the run.
  const oldPrefix = join(sandbox, "old");
  const install = await run(
    process.execPath,
    [
      npmCli,
      "install",
      "--prefix",
      oldPrefix,
      "--no-audit",
      "--no-fund",
      `co-maintainer@${oldVersion}`,
    ],
    env,
  );
  if (!install.ok) {
    throw new Error(`installing ${oldVersion} failed: ${install.stderr}`);
  }
  const oldEntry = join(
    oldPrefix,
    "node_modules",
    "co-maintainer",
    "dist",
    "main.js",
  );

  const version = await run(process.execPath, [oldEntry, "--version"], env);
  record(
    `${oldVersion} --version exits 0`,
    version.ok && version.stdout.trim() === oldVersion,
    version.stdout.trim() || version.stderr.trim(),
  );

  const set = await run(
    process.execPath,
    [
      oldEntry,
      "set",
      "--ai=none",
      "--auth=gh",
      "--low-model=test/low",
      "--high-model=test/high",
    ],
    // Releases after 0.4.13 check the `gh` sign-in here, and CI has none.
    { ...env, ...fakeGhEnv(), PATH: pathWithFakeGh },
  );
  record(
    `${oldVersion} set exits 0`,
    set.ok,
    set.ok ? set.stdout.trim() : set.stderr.trim(),
  );

  if (isWindows()) {
    recordSkip(
      `${oldVersion} init`,
      "0.4.13 has no gh override and Node cannot spawn a .cmd through PATH",
    );
  } else {
    // 0.4.13 inits without a provider. Later releases refuse `--ai=none`.
    const oldInit =
      oldVersion === FIRST_BASELINE
        ? await run(
            process.execPath,
            [
              oldEntry,
              "init",
              REPO,
              "--ai=none",
              "--auth=gh",
              "--include-codebase",
              "--include-pull-requests",
              "--include-commit-history",
            ],
            { ...env, CM_FAKE_AI: "1", PATH: pathWithFakeGh },
          )
        : await initWithFakeAi(process.execPath, [oldEntry], env);
    record(
      `${oldVersion} init wrote config.json, repos and cache.db`,
      oldInit.ok,
      oldInit.ok ? "" : oldInit.stderr.trim().slice(0, 400),
    );
  }

  const oldFirst = await serveAndStop(process.execPath, [oldEntry], env);
  record(
    `${oldVersion} serve created app.db and answered /api/health`,
    oldFirst.up,
    oldFirst.detail,
  );
  if (!oldFirst.up) {
    throw new Error(`${oldVersion}'s own serve is not healthy`);
  }
  const configBefore = await readFile(env.CM_CONFIG_PATH!, "utf8");
  return { oldEntry, configBefore };
}

/** Step 2: the branch upgrades it, and a migration must back up first. Returns
 * app.db's migration number from before the upgrade. */
async function upgradeWithBranch({ env }: CheckRun): Promise<number> {
  const migrationBefore = appDbMigration(env.CM_APP_DB!);
  const upgraded = await serveAndStop(
    runtimeExecPath(),
    runtimeRunArgs("main.ts", []),
    { ...env, CM_FAKE_AI: "1" },
  );
  record(
    "branch serve opened app.db and answered /api/health",
    upgraded.up,
    upgraded.detail,
  );
  if (!upgraded.up) throw new Error("the branch's serve is not healthy");
  // Data the upgrade writes, which a rollback is meant to discard.
  const branchInit = await initWithFakeAi(
    runtimeExecPath(),
    runtimeRunArgs("main.ts", []),
    env,
  );
  record(
    "branch init runs after the upgrade",
    branchInit.ok,
    branchInit.ok ? "" : branchInit.stderr.trim().slice(0, 400),
  );
  return migrationBefore;
}

/** Step 3: the way back, which depends on what the upgrade did. */
async function takeWayBack({
  oldVersion,
  sandbox,
  env,
  oldEntry,
  configBefore,
  migrationBefore,
}: CheckRun & {
  oldEntry: string;
  configBefore: string;
  migrationBefore: number;
}): Promise<void> {
  const migrationAfter = appDbMigration(env.CM_APP_DB!);
  const manifest = join(sandbox, "backups", "previous", "manifest.json");
  if (migrationAfter === migrationBefore) {
    console.log(
      `path from ${oldVersion}: no rollback, because the upgrade ran no app.db migration (still ${migrationAfter}). ${oldVersion} runs on the upgraded data.`,
    );
    record(`${oldVersion}: no backup was taken`, !existsSync(manifest));
    const oldAgain = await serveAndStop(process.execPath, [oldEntry], env);
    record(
      `${oldVersion} serve opened the upgraded app.db and answered /api/health`,
      oldAgain.up,
      oldAgain.detail,
    );
    return;
  }
  console.log(
    `path from ${oldVersion}: rollback, because the upgrade migrated app.db from ${migrationBefore} to ${migrationAfter}.`,
  );
  record(`${oldVersion}: the upgrade left a backup`, existsSync(manifest));
  const rollback = await run(
    runtimeExecPath(),
    runtimeRunArgs("main.ts", ["rollback", "--yes"]),
    env,
  );
  record(
    "branch rollback restored the backup",
    rollback.ok,
    rollback.ok ? "" : rollback.stderr.trim().slice(0, 400),
  );
  const configAfter = JSON.parse(
    await readFile(env.CM_CONFIG_PATH!, "utf8"),
  ) as Record<string, unknown>;
  const configWas = JSON.parse(configBefore) as Record<string, unknown>;
  const changed = [
    ...new Set([...Object.keys(configWas), ...Object.keys(configAfter)]),
  ].filter(
    (key) =>
      JSON.stringify(configWas[key]) !== JSON.stringify(configAfter[key]),
  );
  record(
    "rollback restored config.json",
    changed.length === 0,
    changed.length ? `differs in: ${changed.join(", ")}` : "",
  );

  const oldAgain = await serveAndStop(process.execPath, [oldEntry], env);
  record(
    `${oldVersion} serve opened the restored app.db and answered /api/health`,
    oldAgain.up,
    oldAgain.detail,
  );
}

/** One full upgrade and way back, from `oldVersion`. */
async function checkFrom(oldVersion: string): Promise<void> {
  console.log(`\n=== downgrade check from ${oldVersion} ===`);
  const sandbox = await makeTempDir({ prefix: "cm-downgrade-" });
  const env = sandboxEnv(sandbox);

  try {
    // A `gh` on PATH that runs the shared fake. 0.4.13 has no override hook, so
    // this is the only way to keep its `remake` off the network.
    const ghDir = join(sandbox, "bin");
    await mkdir(ghDir, { recursive: true });
    await writeTextFile(
      join(ghDir, "gh"),
      `#!/bin/sh\nexec "${process.execPath}" "${fakeGh}" "$@"\n`,
    );
    await chmod(join(ghDir, "gh"), 0o755);
    const pathWithFakeGh = `${ghDir}:${process.env.PATH ?? ""}`;

    const context = { oldVersion, sandbox, env, pathWithFakeGh };
    const published = await writeStateWithOldRelease(context);
    const migrationBefore = await upgradeWithBranch(context);
    await takeWayBack({ ...context, ...published, migrationBefore });
  } finally {
    await remove(sandbox, { recursive: true }).catch(() => {});
  }
}

/** The version this branch is, and the newest release on npm below it. */
async function newerBaseline(): Promise<string> {
  const { version } = JSON.parse(
    await readFile(join(projectRoot, "package.json"), "utf8"),
  ) as { version: string };
  const view = await run(
    process.execPath,
    [npmCli, "view", "co-maintainer", "versions", "--json"],
    process.env,
  );
  if (!view.ok) {
    throw new Error(
      `downgrade check failed: npm view co-maintainer versions exited ${view.code}: ${view.stderr.trim().slice(0, 400)}`,
    );
  }
  return newestEarlierRelease(view.stdout, version);
}

const baselines = [...new Set([FIRST_BASELINE, await newerBaseline()])];
console.log(`baselines: ${baselines.join(", ")}`);
for (const baseline of baselines) await checkFrom(baseline);

const failures = steps.filter((step) => !step.ok);
if (failures.length > 0) {
  throw new Error(
    `downgrade check failed:\n${failures
      .map((step) => `  ${step.step} · ${step.detail}`)
      .join("\n")}`,
  );
}
console.log(
  `downgrade check ok · ${steps.length} steps · from ${baselines.join(" and ")}`,
);
if (skips.length > 0) {
  console.log(
    `skipped ${skips.length} step(s), so this is a partial check · ${skips.join(", ")}`,
  );
}
