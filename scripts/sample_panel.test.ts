import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isolateTestFile } from "../src/testing/locations.ts";
import { createSamplePanel, RUN_JOB } from "./sample_panel.ts";

isolateTestFile();

/** A second `close()` resolves, but reports the folder it no longer finds and
 * sets the exit code. Both are put back, so the test runner does not fail. */
async function closeTwice(panel: { close(): Promise<void> }): Promise<void> {
  const exitCode = process.exitCode;
  const logged = mock.method(console, "error", () => {});
  try {
    await panel.close();
    assert.equal(logged.mock.callCount(), 0);
    await panel.close();
    assert.match(
      String(logged.mock.calls[0]?.arguments[0]),
      /^sample folder not removed: /,
    );
    assert.equal(process.exitCode, 1);
  } finally {
    logged.mock.restore();
    process.exitCode = exitCode ?? 0;
  }
}

/** The sandbox folder, read from a path the panel puts inside it. */
function folderOf(env: Record<string, string | undefined>): string {
  return dirname(env.CM_APP_DB!);
}

test("a sample panel that never started stops and closes twice", async () => {
  const panel = await createSamplePanel("cm-sample-panel-test-");
  try {
    assert.equal(await panel.stop(), undefined);
    assert.equal(await panel.stop(), undefined);
  } finally {
    await closeTwice(panel);
  }
  assert.equal(existsSync(folderOf(panel.env)), false);
});

test("a start that fails half way still stops and closes twice", async () => {
  const panel = await createSamplePanel("cm-sample-panel-test-");
  try {
    // A file where the repositories folder goes, so the first step throws.
    writeFileSync(panel.env.CM_REPOS_DIR!, "");
    await assert.rejects(panel.start(), { code: "ENOTDIR" });
    assert.equal(await panel.stop(), undefined);
  } finally {
    await closeTwice(panel);
  }
  assert.equal(existsSync(folderOf(panel.env)), false);
});

test("a started sample panel serves, stops and closes twice", async () => {
  const panel = await createSamplePanel("cm-sample-panel-test-");
  try {
    const base = await panel.start();
    assert.equal((await fetch(`${base}/login`)).status, 200);
    panel.insertRunningJob();
    const db = panel.database();
    try {
      const lines = db
        .prepare<{ n: number }>(
          "SELECT COUNT(*) AS n FROM job_logs WHERE job_id = ?",
        )
        .get(RUN_JOB);
      assert.equal(lines?.n, 45);
    } finally {
      db.close();
    }
    const output = await panel.stop();
    assert.equal(typeof output?.stdout, "string");
    assert.deepEqual(await panel.stop(), output);
    await assert.rejects(fetch(`${base}/login`));
  } finally {
    await closeTwice(panel);
  }
  assert.equal(existsSync(folderOf(panel.env)), false);
});
