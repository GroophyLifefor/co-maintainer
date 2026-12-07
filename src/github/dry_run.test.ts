import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitHubClient } from "../types.ts";
import { dryRunClient } from "./dry_run.ts";

function recordingClient(sent: string[]): GitHubClient {
  return {
    request: async (e) => (sent.push(`GET ${e}`), {}) as never,
    pages: async (e) => (sent.push(`GET ${e}`), []),
    write: async (e) => (sent.push(`POST ${e}`), {}) as never,
    patch: async (e) => (sent.push(`PATCH ${e}`), {}) as never,
    createCheckRun: async (e) => (sent.push(`CHECK ${e}`), {}) as never,
    updateCheckRun: async (e) => (sent.push(`CHECK ${e}`), {}) as never,
  };
}

test("staging: a review flow sends 0 writes and records each one", async () => {
  const sent: string[] = [];
  const blocked: string[] = [];
  const c = dryRunClient(recordingClient(sent), (b) =>
    blocked.push(`${b.method} ${b.endpoint}`),
  );
  await c.request("repos/o/r/pulls/1");
  await c.pages("repos/o/r/pulls/1/files");
  const res = await c.write!<{ id: number }>("repos/o/r/pulls/1/reviews", {});
  await c.patch!("repos/o/r/issues/comments/9", {});
  await c.createCheckRun!("repos/o/r/check-runs", {});
  await c.updateCheckRun!("repos/o/r/check-runs/2", {});
  assert.deepEqual(sent, [
    "GET repos/o/r/pulls/1",
    "GET repos/o/r/pulls/1/files",
  ]);
  assert.equal(blocked.length, 4);
  assert.equal(typeof res.id, "number");
});

test("not staging: the same flow writes (discriminating case)", async () => {
  const sent: string[] = [];
  const c = recordingClient(sent);
  await c.write!("repos/o/r/pulls/1/reviews", {});
  assert.deepEqual(sent, ["POST repos/o/r/pulls/1/reviews"]);
});
