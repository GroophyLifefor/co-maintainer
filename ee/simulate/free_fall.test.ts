/** A license that is not renewed falls back to the free product after 30
 * days. The modules close and everything the customer's own data holds stays:
 * the review rows, the license file and the log of changes. Tried on a real
 * database file that is closed and opened again, as restarts do. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  bindLicense,
  readInstallId,
  readLicenseState,
} from "../license/bind.ts";
import { sqliteLicenseStore } from "../license/sqlite_store.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");

test("the free fall closes the modules and keeps the database as it was", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-free-fall-"));
  const path = join(dir, "app.db");
  let db: DatabaseSync | undefined;
  const open = () => {
    db?.close();
    db = new DatabaseSync(path);
    return db;
  };
  try {
    const signer = makeTestSigner();
    const first = open();
    first.exec(
      "CREATE TABLE reviews (id INTEGER PRIMARY KEY, repo TEXT, pr INTEGER, body TEXT)",
    );
    const insert = first.prepare(
      "INSERT INTO reviews (repo, pr, body) VALUES (?, ?, ?)",
    );
    for (let pr = 1; pr <= 25; pr++) insert.run("acme/app", pr, `review ${pr}`);
    const rows = () =>
      open()
        .prepare("SELECT id, repo, pr, body FROM reviews ORDER BY id")
        .all();
    const before = rows();

    const file = signer.sign({
      install_id: readInstallId(open()),
      modules: ["sso", "rbac", "audit"],
      expires_at: iso(END),
    });
    assert.ok(bindLicense(open(), file, START, signer.keys).ok);
    assert.deepEqual(
      readLicenseState(open(), START + DAY, signer.keys).modules,
      ["sso", "rbac", "audit"],
    );

    // Day 29 after the end: still open. Day 31: free, every module closed.
    assert.equal(
      readLicenseState(open(), END + 29 * DAY, signer.keys).status,
      "extension",
    );
    const free = readLicenseState(open(), END + 31 * DAY, signer.keys);
    assert.equal(free.status, "free");
    assert.deepEqual(free.modules, []);
    assert.equal(free.dryRun, false);

    // The data is the same rows, after a restart too, and so are the file
    // and the log, so a new license brings the modules back with no loss.
    assert.deepEqual(rows(), before);
    const store = sqliteLicenseStore(open());
    assert.equal(store.getActive()?.text, file.trim());
    assert.ok(store.events().some((event) => event.detail.endsWith("-> free")));
    const renewal = signer.sign({
      id: "lic-renewed",
      install_id: readInstallId(open()),
      modules: ["sso"],
      not_before: iso(END),
      expires_at: iso(END + 365 * DAY),
    });
    // The renewal has one module of the earlier three, so the admin confirms
    // the reduction, as the License page asks.
    const bound = bindLicense(open(), renewal, END + 40 * DAY, signer.keys);
    assert.equal(bound.ok, false);
    assert.ok(
      bindLicense(open(), renewal, END + 40 * DAY, signer.keys, {
        confirmReduction: true,
      }).ok,
    );
    assert.deepEqual(
      readLicenseState(open(), END + 41 * DAY, signer.keys).modules,
      ["sso"],
    );
    assert.deepEqual(rows(), before);
  } finally {
    try {
      db?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
