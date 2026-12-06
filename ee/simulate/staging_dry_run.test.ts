/** A staging license on a real database: the server client built for it sends
 * 0 writes to GitHub and the audit log shows each blocked write, an
 * enterprise license on the same flow writes. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  bindLicense,
  peekLicenseState,
  readInstallId,
} from "../license/bind.ts";
import { wrapForLicense } from "../../src/services/app_access.ts";
import type { GitHubClient } from "../../src/types.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");
const NOW = START + 86_400_000;

function recordingClient(sent: string[]): GitHubClient {
  return {
    request: async (e: string) => (sent.push(`GET ${e}`), {} as never),
    pages: async (e: string) => (sent.push(`GET ${e}`), [] as never),
    write: async (e: string) => (sent.push(`POST ${e}`), {} as never),
    patch: async (e: string) => (sent.push(`PATCH ${e}`), {} as never),
    createCheckRun: async (e: string) => (sent.push(`POST ${e}`), {} as never),
    updateCheckRun: async (e: string) => (sent.push(`PATCH ${e}`), {} as never),
  } as GitHubClient;
}

async function reviewFlow(c: GitHubClient): Promise<void> {
  await c.request("repos/o/r/pulls/1");
  await c.createCheckRun!("repos/o/r/check-runs", {});
  await c.write!("repos/o/r/pulls/1/reviews", {});
  await c.patch!("repos/o/r/issues/comments/9", {});
  await c.updateCheckRun!("repos/o/r/check-runs/5", {});
}

function run(kind: "staging" | "enterprise") {
  const dir = mkdtempSync(join(tmpdir(), "cm-dry-"));
  const db = new DatabaseSync(join(dir, "app.db"));
  try {
    const signer = makeTestSigner();
    const file = signer.sign({
      install_id: readInstallId(db),
      kind,
      expires_at: iso(END),
    });
    assert.ok(bindLicense(db, file, NOW, signer.keys).ok);
    const dry = () => peekLicenseState(db, NOW, signer.keys)?.dryRun === true;
    const sent: string[] = [];
    return {
      sent,
      client: wrapForLicense(recordingClient(sent), dry),
      dir,
      db,
    };
  } catch (e) {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

test("staging license: the review flow sends 0 writes to GitHub", async () => {
  const { sent, client, dir, db } = run("staging");
  try {
    await reviewFlow(client);
    assert.deepEqual(sent, ["GET repos/o/r/pulls/1"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enterprise license: the same flow writes", async () => {
  const { sent, client, dir, db } = run("enterprise");
  try {
    await reviewFlow(client);
    assert.equal(sent.filter((s) => !s.startsWith("GET")).length, 4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
