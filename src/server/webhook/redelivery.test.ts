/** A delivery whose dispatch threw can be delivered again. Dispatch is made
 * to throw by moving the jobs table away, so enqueueing fails like any
 * passing database error would. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../app.ts";
import { hmacSha256Hex } from "./signature.ts";
import { closeAppDb, getAppDb, openAppDb } from "../../store/app_db.ts";
import { writeUserConfig } from "../../config.ts";
import { activateRepo, markKnowledgeBuilt } from "../../store/repos.ts";
import { listSkipped } from "../../store/deliveries.ts";
import { getQueuedJob } from "../../store/jobs.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

const SECRET = "webhook-secret";
const REPO = "acme/widgets";

type App = ReturnType<typeof createApp>;

async function withApp(fn: (app: App) => Promise<void>): Promise<void> {
  const originalConfig = getEnv("CM_CONFIG_PATH");
  const originalDb = getEnv("CM_APP_DB");
  const dirs: string[] = [];
  const newDir = () => {
    const dir = tempDirSync();
    dirs.push(dir);
    return dir;
  };
  try {
    setEnv("CM_CONFIG_PATH", `${newDir()}/config.json`);
    setEnv("CM_APP_DB", `${newDir()}/app.db`);
    await openAppDb();
    await writeUserConfig({
      auth: "gh",
      ai: "none",
      githubWebhookSecret: SECRET,
    });
    activateRepo(REPO, 1);
    markKnowledgeBuilt(REPO, "sha");
    await fn(createApp({ password: "webhook-test" }));
  } finally {
    try {
      await closeAppDb();
    } finally {
      if (originalConfig === undefined) deleteEnv("CM_CONFIG_PATH");
      else setEnv("CM_CONFIG_PATH", originalConfig);
      if (originalDb === undefined) deleteEnv("CM_APP_DB");
      else setEnv("CM_APP_DB", originalDb);
      // Try every directory, then report the first failure.
      const removals = await Promise.allSettled(
        dirs.map((dir) => removePath(dir, { recursive: true })),
      );
      for (const removal of removals) {
        if (removal.status === "rejected") throw removal.reason;
      }
    }
  }
}

async function deliver(app: App, deliveryId: string) {
  const body = JSON.stringify({
    action: "opened",
    number: 11,
    pull_request: {
      number: 11,
      draft: false,
      user: { login: "octocat", type: "User" },
      additions: 8,
      deletions: 1,
      changed_files: 1,
    },
    repository: { full_name: REPO },
  });
  const hex = await hmacSha256Hex(SECRET, new TextEncoder().encode(body));
  const response = await app.fetch(
    new Request("http://localhost/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": `sha256=${hex}`,
      },
      body,
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function deliverWhileBroken(app: App, deliveryId: string) {
  getAppDb().exec("ALTER TABLE jobs RENAME TO jobs_away");
  try {
    return await deliver(app, deliveryId);
  } finally {
    getAppDb().exec("ALTER TABLE jobs_away RENAME TO jobs");
  }
}

function outcomes(deliveryId: string): string[] {
  return getAppDb()
    .prepare<{ outcome: string }>(
      "SELECT outcome FROM deliveries WHERE delivery_id = ?",
    )
    .all(deliveryId)
    .map((row) => row.outcome);
}

test("a delivery whose dispatch throws is answered 500 and recorded as an error", async () => {
  await withApp(async (app) => {
    const failed = await deliverWhileBroken(app, "del-error");
    assert.equal(failed.status, 500);
    assert.equal(failed.body.outcome, "error");
    assert.match(String(failed.body.reason), /no such table/);
    assert.deepEqual(outcomes("del-error"), ["error"]);
    const skipped = listSkipped(REPO);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].outcome, "error");
  });
});

test("the same delivery id after an error is processed, then is a duplicate", async () => {
  await withApp(async (app) => {
    await deliverWhileBroken(app, "del-retry");
    const retried = await deliver(app, "del-retry");
    assert.equal(retried.status, 200);
    assert.equal(retried.body.outcome, "enqueued");
    const job = getQueuedJob(REPO, 11);
    assert.ok(job, "no queued review job");
    assert.ok(outcomes("del-retry").includes("enqueued"));

    // One record of this id is no longer an error, so it is not run again.
    const third = await deliver(app, "del-retry");
    assert.equal(third.status, 200);
    assert.equal(third.body.outcome, "duplicate");
    assert.equal(getQueuedJob(REPO, 11)?.id, job.id);
  });
});

test("the same delivery id after an enqueued outcome is a duplicate", async () => {
  await withApp(async (app) => {
    const first = await deliver(app, "del-same");
    assert.equal(first.body.outcome, "enqueued");
    const job = getQueuedJob(REPO, 11);
    assert.ok(job, "no queued review job");
    const second = await deliver(app, "del-same");
    assert.equal(second.status, 200);
    assert.equal(second.body.outcome, "duplicate");
    assert.equal(getQueuedJob(REPO, 11)?.id, job.id);
  });
});

test("a delivery that failed twice is processed on the third send", async () => {
  await withApp(async (app) => {
    const first = await deliverWhileBroken(app, "del-twice");
    const second = await deliverWhileBroken(app, "del-twice");
    for (const failed of [first, second]) {
      assert.equal(failed.status, 500);
      assert.equal(failed.body.outcome, "error");
    }
    const third = await deliver(app, "del-twice");
    assert.equal(third.status, 200);
    assert.equal(third.body.outcome, "enqueued");
    assert.ok(getQueuedJob(REPO, 11), "no queued review job");
  });
});
