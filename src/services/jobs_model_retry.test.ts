/** A cancelled job stops waiting to send a model call again, whatever its type:
 * the runner hands every job's cancel signal to the retry wait. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { callModel } from "../ai/retry.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { getJob, insertJob } from "../store/jobs.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { cancel, claimAndRun, registerHandler } from "./jobs.ts";

isolateTestFile();

test("a cancelled remote review ends the wait with no further model call", async () => {
  let calls = 0;
  let started = () => {};
  const firstCall = new Promise<void>((resolve) => (started = resolve));
  // A handler that wraps nothing itself, as the real ones do.
  registerHandler("remote_review", {
    async run() {
      await callModel(
        {} as never,
        async () => {
          calls++;
          started();
          return new Response("busy", {
            status: 503,
            headers: { "retry-after": "2" },
          });
        },
        (response) => response.text(),
      );
    },
  });
  const saved = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    insertJob({ id: "job-cancel", type: "remote_review", repo: "acme/app" });
    const running = claimAndRun();
    await firstCall;
    // Let the call reach its wait.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(cancel("job-cancel"));
    await running;
    assert.equal(calls, 1);
    assert.equal(getJob("job-cancel")?.status, "canceled");
  } finally {
    // Each step runs even when an earlier one fails.
    try {
      await closeAppDb();
    } finally {
      if (saved === undefined) deleteEnv("CM_APP_DB");
      else setEnv("CM_APP_DB", saved);
      await removePath(dir, { recursive: true });
    }
  }
});
