/** `co-maintainer clear` leaves the same audit row as the dashboard, signed
 * `cli`, and never creates an app database only to write it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { run, reportCliError } from "../main.ts";
import {
  appDbPath,
  closeAppDb,
  isAppDbOpen,
  openAppDb,
} from "../../store/app_db.ts";
import { listAudit } from "../../store/audit.ts";
import { cacheDbPath, reposDir } from "../../config.ts";
import { stat } from "../../util/runtime.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

type Captured = { stdout: string; stderr: string; exitCode: number };

class ExitSentinel extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** Runs the CLI with `console` and `process.exit` stood down, like the
 * registry tests, so one test can observe many paths. */
async function capture(args: string[]): Promise<Captured> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = console.log;
  const error = console.error;
  const previousExit = process.exit;
  const previousCode = process.exitCode;
  let exitCode: number | undefined;
  console.log = (...parts: unknown[]) => stdout.push(parts.join(" "));
  console.error = (...parts: unknown[]) => stderr.push(parts.join(" "));
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new ExitSentinel(code ?? 0);
  }) as typeof process.exit;
  process.exitCode = undefined;
  try {
    await run(args);
  } catch (thrown) {
    if (!(thrown instanceof ExitSentinel)) reportCliError(thrown);
  } finally {
    console.log = log;
    console.error = error;
    process.exit = previousExit;
    exitCode ??= process.exitCode;
    process.exitCode = previousCode;
  }
  return {
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    exitCode: exitCode ?? 0,
  };
}

const ENV_NAMES = [
  "CM_CONFIG_PATH",
  "CM_REPOS_DIR",
  "CM_APP_DB",
  "CM_CLONES_DIR",
  "CM_TOOLS_DIR",
  "XDG_CACHE_HOME",
  "LOCALAPPDATA",
  "APPDATA",
  "XDG_CONFIG_HOME",
];

async function sandbox(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = tempDirSync();
  const saved = new Map(ENV_NAMES.map((name) => [name, getEnv(name)] as const));
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_CLONES_DIR", `${dir}/clones`);
  setEnv("CM_TOOLS_DIR", `${dir}/tools`);
  setEnv("XDG_CACHE_HOME", `${dir}/cache`);
  setEnv("XDG_CONFIG_HOME", `${dir}/config`);
  setEnv("LOCALAPPDATA", `${dir}/localappdata`);
  setEnv("APPDATA", `${dir}/appdata`);
  try {
    await fn(dir);
  } finally {
    if (isAppDbOpen()) await closeAppDb();
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    await removePath(dir, { recursive: true }).catch(() => {});
  }
}

async function seedGuides(repo: string): Promise<void> {
  await mkdirPath(`${reposDir()}/${repo}`, { recursive: true });
  await writeTextFile(`${reposDir()}/${repo}/SKILL.md`, "# guide\n");
}

async function createDb(): Promise<void> {
  await openAppDb();
  await closeAppDb();
}

/** What the log holds, read the way another process would after the CLI. */
async function rows() {
  await openAppDb();
  try {
    return listAudit({}, 50, 0).items.map(
      ({ kind, summary, target, actor }) => ({ kind, summary, target, actor }),
    );
  } finally {
    await closeAppDb();
  }
}

async function ok(args: string[]): Promise<void> {
  const result = await capture(args);
  assert.equal(result.exitCode, 0, result.stderr);
}

for (const [flags, suffix] of [
  [[], ""],
  [["--include-cache"], ", cache included"],
] as const) {
  test(`clear owner/repo ${flags.join(" ")} writes one row as cli`, async () => {
    await sandbox(async () => {
      await createDb();
      await seedGuides("acme/web");
      await ok(["clear", "acme/web", ...flags]);
      assert.deepEqual(await rows(), [
        {
          kind: "repo",
          summary: `Cleared the repository knowledge${suffix}`,
          target: "acme/web",
          actor: "cli",
        },
      ]);
    });
  });

  test(`clear all ${flags.join(" ")} writes one row as cli`, async () => {
    await sandbox(async () => {
      await createDb();
      for (const repo of ["acme/web", "acme/api", "acme/docs"]) {
        await seedGuides(repo);
      }
      await ok(["clear", "all", "--yes", ...flags]);
      assert.deepEqual(await rows(), [
        {
          kind: "repo",
          summary: `Cleared the knowledge of 3 repositories${suffix}`,
          target: null,
          actor: "cli",
        },
      ]);
    });
  });
}

test("clear all with no repositories writes a row saying 0", async () => {
  await sandbox(async () => {
    await createDb();
    await ok(["clear", "all", "--yes"]);
    assert.deepEqual(await rows(), [
      {
        kind: "repo",
        summary: "Cleared the knowledge of 0 repositories",
        target: null,
        actor: "cli",
      },
    ]);
  });
});

test("without an app database clear works as before and creates none", async () => {
  await sandbox(async () => {
    await seedGuides("acme/web");
    await ok(["clear", "acme/web"]);
    await ok(["clear", "all", "--yes"]);
    await assert.rejects(stat(appDbPath()), "clear created app.db");
    // The same commands write once there is one.
    await createDb();
    await ok(["clear", "acme/web"]);
    assert.equal((await rows()).length, 1);
  });
});

test("a clear that fails or is not confirmed writes nothing", async () => {
  await sandbox(async () => {
    await createDb();
    await seedGuides("acme/web");
    const unconfirmed = await capture(["clear", "all"]);
    assert.notEqual(unconfirmed.exitCode, 0);
    const path = cacheDbPath();
    await mkdirPath(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await writeTextFile(path, "this is not a sqlite database\n".repeat(200));
    for (const args of [
      ["clear", "acme/web"],
      ["clear", "all", "--yes"],
    ]) {
      // The failed attempt before this one already took the guides.
      await seedGuides("acme/web");
      let failed: boolean;
      try {
        failed = (await capture(args)).exitCode !== 0;
      } catch {
        failed = true;
      }
      assert.ok(failed, `${args.join(" ")} did not fail`);
    }
    assert.deepEqual(await rows(), []);
    await writeTextFile(path, "");
    await ok(["clear", "acme/web"]);
    assert.equal((await rows()).length, 1);
  });
});
