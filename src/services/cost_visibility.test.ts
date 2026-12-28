/** What the `cost_permission` crawl does not ask: the run summary a job log
 * ends with, and the sync of a remote token, which has no user behind it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { writeUserConfig } from "../config.ts";
import { setRemoteSyncResult } from "../remote/server/sessions.ts";
import { REMOTE_SCHEMA_VERSION } from "../remote/schema.ts";
import { createApp } from "../server/app.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { appendLog } from "../store/job_logs.ts";
import { insertJob, setJobStatus } from "../store/jobs.ts";
import { activateRepo } from "../store/repos.ts";
import { insertRemoteReview } from "../store/reviews.ts";
import { getOrCreateRemoteSubject } from "../store/subjects.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { formatRunSummary } from "../util/run_summary.ts";
import { logMessageWithoutCost } from "./cost_visibility.ts";
import { createRemoteToken } from "./remote_tokens.ts";

isolateTestFile();

test("a job log line loses its cost and keeps the rest", () => {
  const run = { durationMs: 2000, tokensIn: 10, tokensOut: 5 };
  const kept = "Done in 2.0s · 10 in, 5 out tokens";
  for (const summary of [
    { ...run, costUsd: 0.0016 },
    { ...run, costUsd: null },
    { ...run, costUsd: null, costNote: "no price (openai)" },
  ]) {
    assert.equal(logMessageWithoutCost(formatRunSummary(summary)), kept);
  }
  assert.equal(
    logMessageWithoutCost("AI total · calls=3 · cost=0.0016"),
    "AI total · calls=3",
  );
  const other = "fixed the price of $5 · see the notes";
  assert.equal(logMessageWithoutCost(other), other);
});

async function sync(
  modules: string[],
  billedTo: "server" | "byok",
  extensionUsd?: number,
) {
  return withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({ auth: "gh", ai: "none" });
      activateRepo("acme/widgets", 9);
      const signer = makeTestSigner();
      const app = createApp({ password: "pw-pw-pw", licenseKeys: signer.keys });
      const post = async (path: string, body: unknown, token?: string) => {
        const response = await app.fetch(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-requested-with": "co-maintainer",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
          }),
        );
        return { status: response.status, body: await response.json() };
      };
      const login = await post("/api/login", { password: "pw-pw-pw" });
      const now = Date.now();
      const loaded = await post(
        "/api/license",
        {
          text: signer.sign({
            install_id: readInstallId(getAppDb()),
            modules,
            issued_at: iso(now - 86_400_000),
            not_before: iso(now - 86_400_000),
            expires_at: iso(now + 86_400_000),
          }),
        },
        login.body.token,
      );
      assert.equal(loaded.status, 200);

      const token = await createRemoteToken("laptop");
      insertJob({
        id: "job-1",
        type: "review",
        repo: "acme/widgets",
        args: {},
      });
      setJobStatus("job-1", "done");
      appendLog("job-1", "info", "AI total · calls=1 · cost=0.5000");
      insertRemoteReview({
        id: "rev-1",
        subjectId: getOrCreateRemoteSubject("acme/widgets", "topic", token.id)
          .id,
        repo: "acme/widgets",
        branch: "topic",
        tokenId: token.id,
        tokenName: "laptop",
        jobId: "job-1",
        scope: "full",
        model: "config/high",
      });
      const usage = { tokensIn: 10, costUsd: 0.5, billedTo };
      setRemoteSyncResult(
        "job-1",
        extensionUsd === undefined
          ? { usage }
          : {
              usage: {
                ...usage,
                costUsd: 0.5 + extensionUsd,
                reviewCostUsd: 0.5,
                extensionsCostUsd: extensionUsd,
              },
              extensions: [
                { id: "lint", usage: { tokensIn: 3, costUsd: extensionUsd } },
              ],
            },
      );
      const answer = await post(
        "/api/remote/reviews/job-1/sync",
        { schemaVersion: REMOTE_SCHEMA_VERSION, afterLogSeq: 0 },
        token.token,
      );
      assert.equal(answer.status, 200);
      return {
        usage: answer.body.result.usage,
        extensions: answer.body.result.extensions,
        log: answer.body.logs[0].message,
      };
    } finally {
      await closeAppDb();
    }
  });
}

test("with roles on, a remote sync carries no cost billed to the server", async () => {
  const hidden = await sync(["rbac"], "server");
  assert.deepEqual(hidden.usage, { tokensIn: 10, billedTo: "server" });
  assert.equal(hidden.log, "AI total · calls=1");
  assert.equal((await sync(["rbac"], "byok")).usage.costUsd, 0.5);
  assert.equal((await sync([], "server")).usage.costUsd, 0.5);
});

test("with roles on, a remote sync carries no extension cost either", async () => {
  const unpriced = [{ id: "lint", usage: { tokensIn: 3 } }];
  const hidden = await sync(["rbac"], "server", 0.25);
  assert.deepEqual(hidden.usage, { tokensIn: 10, billedTo: "server" });
  assert.deepEqual(hidden.extensions, unpriced);
  // Extensions run on the server, never on the key of the person who asked.
  const own = await sync(["rbac"], "byok", 0.25);
  assert.deepEqual(own.usage, {
    tokensIn: 10,
    billedTo: "byok",
    costUsd: 0.5,
    reviewCostUsd: 0.5,
  });
  assert.deepEqual(own.extensions, unpriced);
  const open = await sync([], "server", 0.25);
  assert.equal(open.usage.costUsd, 0.75);
  assert.equal(open.extensions[0].usage.costUsd, 0.25);
});
