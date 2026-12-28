/** The date of the last webhook outlives the delivery rows: the cleanup
 * deletes old rows, and a server that got nothing for a month must still say
 * when GitHub last reached it instead of looking unfinished. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Database } from "./sqlite.ts";
import { closeAppDb, getAppDb, openAppDb } from "./app_db.ts";
import { migrations } from "./migrations.ts";
import {
  deleteDeliveriesBefore,
  lastWebhookAt,
  recordDelivery,
} from "./deliveries.ts";
import { writeUserConfig } from "../config.ts";
import { setupChecklist } from "../services/setup_checklist.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const WEBHOOK_URL = "https://example.com/github/webhook";

async function withEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const keys = ["CM_APP_DB", "CM_CONFIG_PATH", "CM_REPOS_DIR"];
  const original = keys.map((key) => getEnv(key));
  let dir: string | undefined;
  try {
    dir = tempDirSync();
    setEnv("CM_APP_DB", `${dir}/app.db`);
    setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
    setEnv("CM_REPOS_DIR", `${dir}/repos`);
    await fn(dir);
  } finally {
    // Each cleanup runs even when an earlier one fails.
    await closeAppDb().catch(() => {});
    keys.forEach((key, i) => {
      try {
        const value = original[i];
        if (value === undefined) deleteEnv(key);
        else setEnv(key, value);
      } catch {
        // keep restoring the other keys
      }
    });
    if (dir !== undefined) {
      await removePath(dir, { recursive: true }).catch(() => {});
    }
  }
}

const appStep = () =>
  setupChecklist(WEBHOOK_URL).find((item) => item.id === "app");

async function withApp(): Promise<void> {
  await writeUserConfig({
    auth: "gh",
    ai: "none",
    githubAppId: "4900449",
    githubAppPrivateKey: "PEM",
  });
}

test("the setup step keeps the last webhook date after old deliveries are deleted", async () => {
  await withEnv(async () => {
    await openAppDb();
    await withApp();
    assert.equal(lastWebhookAt(), undefined);
    assert.equal(appStep()?.done, false);

    recordDelivery({
      deliveryId: "d-1",
      event: "pull_request",
      action: "opened",
      repo: "acme/widgets",
      prNumber: 7,
      outcome: "queued",
    });
    const seen = lastWebhookAt();
    assert.ok(seen);

    // Every row is older than this, as after a month without a webhook.
    const later = new Date(Date.now() + 60_000).toISOString();
    assert.equal(deleteDeliveriesBefore(later), 1);
    assert.equal(lastWebhookAt(), seen);

    const step = appStep();
    assert.equal(step?.done, true);
    assert.match(step?.detail ?? "", new RegExp(seen.slice(0, 10)));
    assert.doesNotMatch(step?.detail ?? "", /Waiting for the first delivery/);
  });
});

test("the date follows the newest delivery, also a failed or skipped one", async () => {
  await withEnv(async () => {
    await openAppDb();
    recordDelivery({ deliveryId: "d-1", event: "ping", outcome: "skipped" });
    const first = lastWebhookAt();
    await new Promise((done) => setTimeout(done, 5));
    recordDelivery({ deliveryId: "d-2", event: "push", outcome: "error" });
    const second = lastWebhookAt();
    assert.ok(first && second && second > first);
    const rows = getAppDb()
      .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_seen")
      .get();
    assert.equal(rows?.n, 1);
  });
});

test("upgrading takes the date from the newest delivery already kept", async () => {
  await withEnv(async (dir) => {
    const at = migrations.findIndex((statements) =>
      statements.some((s) => s.includes("CREATE TABLE webhook_seen")),
    );
    assert.ok(at > 0);
    const db = new Database(`${dir}/app.db`);
    try {
      for (let index = 0; index < at; index++) {
        for (const statement of migrations[index]) db.exec(statement);
        db.exec(`PRAGMA user_version = ${index + 1}`);
      }
      const insert = db.prepare(
        `INSERT INTO deliveries (delivery_id, event, received_at, outcome)
         VALUES (?, 'pull_request', ?, 'queued')`,
      );
      insert.run("old", "2026-10-02T08:00:00.000Z");
      insert.run("new", "2026-11-20T09:30:00.000Z");
    } finally {
      db.close();
    }

    await openAppDb();
    assert.equal(lastWebhookAt(), "2026-11-20T09:30:00.000Z");
  });
});

test("a server that never got a webhook has no date", async () => {
  await withEnv(async () => {
    await openAppDb();
    assert.equal(lastWebhookAt(), undefined);
  });
});
