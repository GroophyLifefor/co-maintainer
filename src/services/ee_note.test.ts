/** The note for changed `ee/` files: shown on the license page and written to
 * the audit log once, and absent with no license. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDashboard } from "../testing/dashboard_pages.ts";
import { getAppDb } from "../store/app_db.ts";
import { listAudit } from "../store/audit.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { MANIFEST_FILE, readEeTree } from "../../ee/license/ee_check.ts";
import {
  iso,
  makeTestManifestSigner,
  makeTestSigner,
} from "../../ee/simulate/license_signer.ts";
import { auditEeNote } from "./ee_note.ts";

const DAY = 86_400_000;

async function withEeTree(
  run: (root: string, manifestKeys: Record<string, string>) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "cm-ee-note-"));
  try {
    mkdirSync(join(root, "license"), { recursive: true });
    writeFileSync(join(root, "license/a.js"), "export const a = 1;\n");
    writeFileSync(join(root, "license/b.js"), "export const b = 2;\n");
    const signer = makeTestManifestSigner();
    const files: Record<string, Buffer> = readEeTree(root);
    writeFileSync(join(root, MANIFEST_FILE), signer.sign(files));
    await run(root, signer.keys);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function loadLicense(
  send: Parameters<Parameters<typeof withDashboard>[0]>[1],
  signer: ReturnType<typeof makeTestSigner>,
) {
  const now = Date.now();
  const file = signer.sign({
    install_id: readInstallId(getAppDb()),
    modules: ["sso"],
    issued_at: iso(now - DAY),
    not_before: iso(now - DAY),
    expires_at: iso(now + 300 * DAY),
  });
  const loaded = await send("POST", "/api/license", { text: file });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.json));
}

test("a changed ee file shows on the page and in the audit log, once", async () => {
  const signer = makeTestSigner();
  await withEeTree(async (root, keys) => {
    await withDashboard(
      async (get, send) => {
        await loadLicense(send, signer);
        const clean = await get("/settings/license");
        assert.doesNotMatch(clean.html, /differ from the release/);
        writeFileSync(join(root, "license/a.js"), "export const a = 99;\n");
        const page = await get("/settings/license");
        assert.match(page.html, /differ from the release/);
        assert.match(page.html, /changed license\/a\.js/);
        const state = { status: "active" } as never;
        assert.equal(auditEeNote(state, { root, keys }), true);
        assert.equal(auditEeNote(state, { root, keys }), false);
        const rows = listAudit({ kind: "license" }, 20, 0).items.filter(
          (row) => row.target === "ee-files",
        );
        assert.equal(rows.length, 1);
        assert.match(rows[0]!.summary, /license\/a\.js/);
        // Many later license entries do not push the note out of reach.
        for (let i = 0; i < 60; i += 1) {
          getAppDb()
            .prepare(
              `INSERT INTO audit_log (at, actor, kind, target, summary)
               VALUES (?, 'admin', 'license', 'license', ?)`,
            )
            .run(new Date(Date.now() + 1000 + i).toISOString(), `entry ${i}`);
        }
        assert.equal(auditEeNote(state, { root, keys }), false);
        writeFileSync(join(root, "license/b.js"), "export const b = 7;\n");
        assert.equal(auditEeNote(state, { root, keys }), true);
      },
      {},
      { licenseKeys: signer.keys, eeManifest: { root, keys } },
    );
  });
});

test("with no license a changed ee file gives no note and no audit entry", async () => {
  await withEeTree(async (root, keys) => {
    writeFileSync(join(root, "license/a.js"), "export const a = 99;\n");
    await withDashboard(
      async (get) => {
        const page = await get("/settings/license");
        assert.doesNotMatch(page.html, /differ from the release/);
        assert.equal(auditEeNote(undefined, { root, keys }), false);
        assert.equal(
          auditEeNote({ status: "none", notes: [] } as never, { root, keys }),
          false,
        );
        assert.equal(listAudit({ kind: "license" }, 20, 0).items.length, 0);
      },
      {},
      { eeManifest: { root, keys } },
    );
  });
});

test("with no manifest file there is no note, as when run from source", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-ee-note-"));
  try {
    writeFileSync(join(root, "x.js"), "1\n");
    await withDashboard(async () => {
      assert.equal(
        auditEeNote({ status: "active", notes: [] } as never, {
          root,
          keys: {},
        }),
        false,
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
