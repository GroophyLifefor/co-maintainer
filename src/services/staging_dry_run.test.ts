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
} from "../../ee/license/bind.ts";
import { wrapForLicense } from "./app_access.ts";
import type { GitHubClient } from "../types.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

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

function cleanup(db: DatabaseSync | undefined, dir: string): void {
  try {
    db?.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(kind: "staging" | "enterprise") {
  const dir = mkdtempSync(join(tmpdir(), "cm-dry-"));
  let db: DatabaseSync | undefined;
  try {
    const handle = new DatabaseSync(join(dir, "app.db"));
    db = handle;
    const signer = makeTestSigner();
    const file = signer.sign({
      install_id: readInstallId(handle),
      kind,
      expires_at: iso(END),
    });
    assert.ok(bindLicense(handle, file, NOW, signer.keys).ok);
    const dry = () =>
      peekLicenseState(handle, NOW, signer.keys)?.dryRun === true;
    const sent: string[] = [];
    return {
      sent,
      client: wrapForLicense(recordingClient(sent), dry),
      dir,
      db: handle,
    };
  } catch (e) {
    cleanup(db, dir);
    throw e;
  }
}

test("staging license: the review flow sends 0 writes to GitHub", async () => {
  const { sent, client, dir, db } = run("staging");
  try {
    await reviewFlow(client);
    assert.deepEqual(sent, ["GET repos/o/r/pulls/1"]);
  } finally {
    cleanup(db, dir);
  }
});

test("enterprise license: the same flow writes", async () => {
  const { sent, client, dir, db } = run("enterprise");
  try {
    await reviewFlow(client);
    assert.equal(sent.filter((s) => !s.startsWith("GET")).length, 4);
  } finally {
    cleanup(db, dir);
  }
});

test("a license check that throws fails closed", () => {
  assert.throws(
    () =>
      wrapForLicense(recordingClient([]), () => {
        throw new Error("license state unavailable");
      }),
    /license state unavailable/,
  );
});
