/** Clearing a secret deletes it from config.json. Other cleared settings are
 * still kept in `clearedSettings` with the time they were cleared. */
import { test } from "node:test";
import { runSet } from "./cli/commands/set.ts";
import {
  readConfig,
  type UserConfig,
  writeRepoConfig,
  writeUserConfig,
} from "./config.ts";
import { isolateTestFile } from "./testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  readTextFile,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "./testing/runtime.ts";

isolateTestFile();

const SECRET_KEYS = [
  "token",
  "githubPat",
  "githubAppPrivateKey",
  "githubWebhookSecret",
  "githubOAuthClientSecret",
  "dashboardPasswordHash",
  "remoteToken",
  "remoteByok",
] as const;

const CLEARED_AT = "2026-01-01T00:00:00.000Z";

const marker = (key: string) => `secret-value-of-${key}-7f3a9c`;

async function withConfig(fn: (path: string) => Promise<void>): Promise<void> {
  const original = getEnv("CM_CONFIG_PATH");
  const dir = tempDirSync();
  const path = `${dir}/config.json`;
  setEnv("CM_CONFIG_PATH", path);
  try {
    await fn(path);
  } finally {
    if (original === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", original);
    await removePath(dir, { recursive: true }).catch(() => {});
  }
}

async function assertNotInFile(path: string, key: string): Promise<void> {
  if ((await readTextFile(path)).includes(marker(key))) {
    throw new Error(`the cleared ${key} value is still in config.json`);
  }
}

/** A config.json as an earlier release left it: every secret cleared once and
 * still sitting in `clearedSettings`. */
async function writeOldConfig(
  path: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const clearedSettings = {
    ...Object.fromEntries(
      SECRET_KEYS.map((key) => [
        key,
        { value: marker(key), clearedAt: CLEARED_AT },
      ]),
    ),
    ...extra,
  };
  await writeTextFile(path, JSON.stringify({ auth: "gh", clearedSettings }));
}

for (const key of SECRET_KEYS) {
  test(`clearing ${key} removes its value from config.json`, async () => {
    await withConfig(async (path) => {
      await writeUserConfig({ [key]: marker(key) } as Partial<UserConfig>);
      await writeUserConfig({ [key]: undefined } as Partial<UserConfig>);

      await assertNotInFile(path, key);
      const config = readConfig();
      if (config[key] !== undefined) throw new Error(`${key} is still set`);
      if (config.clearedSettings?.[key] !== undefined) {
        throw new Error(`${key} has an entry in clearedSettings`);
      }
    });
  });
}

test("set --unset=token removes the token from config.json", async () => {
  await withConfig(async (path) => {
    await writeUserConfig({ token: marker("token") });

    await runSet(["--unset=token"]);

    await assertNotInFile(path, "token");
    if (readConfig().token !== undefined) throw new Error("token is still set");
  });
});

test("a write purges old secrets and keeps other cleared settings", async () => {
  await withConfig(async (path) => {
    const lowModel = { value: "old/model", clearedAt: CLEARED_AT };
    await writeOldConfig(path, { lowModel });

    await writeUserConfig({ highModel: "new/model" });

    for (const key of SECRET_KEYS) await assertNotInFile(path, key);
    const kept = readConfig().clearedSettings?.lowModel;
    if (kept?.value !== "old/model" || kept.clearedAt !== CLEARED_AT) {
      throw new Error("the non-secret cleared setting was changed or lost");
    }
  });
});

test("a write purges old secrets when nothing else was cleared", async () => {
  await withConfig(async (path) => {
    await writeOldConfig(path);

    await writeUserConfig({ highModel: "new/model" });

    for (const key of SECRET_KEYS) await assertNotInFile(path, key);
  });
});

test("a repository settings write purges old secrets too", async () => {
  await withConfig(async (path) => {
    await writeOldConfig(path);

    await writeRepoConfig("acme/widgets", { maxCommits: 5 });

    for (const key of SECRET_KEYS) await assertNotInFile(path, key);
  });
});

test("a cleared non-secret setting is kept with the time", async () => {
  await withConfig(async () => {
    const defaults = { maxPullRequestChangeLines: 100 };
    await writeUserConfig({ defaults, lowModel: "some/model" });

    await writeUserConfig({ defaults: undefined, lowModel: undefined });

    const cleared = readConfig().clearedSettings;
    if (JSON.stringify(cleared?.defaults?.value) !== JSON.stringify(defaults)) {
      throw new Error("the cleared review defaults were not kept");
    }
    if (cleared?.lowModel?.value !== "some/model") {
      throw new Error("the cleared model was not kept");
    }
    if (Number.isNaN(Date.parse(cleared.lowModel.clearedAt))) {
      throw new Error("clearedAt is not a time");
    }
  });
});
