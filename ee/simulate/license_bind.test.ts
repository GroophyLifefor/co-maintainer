/** The binding as `set --license` and `serve` use it, on a real database file:
 * a valid file is active, the daily check moves the state on day 3, 7 and 30
 * after the end, and a clock set back does not wind the time back. */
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
  startLicenseCheck,
} from "../license/bind.ts";
import { sqliteLicenseStore } from "../license/sqlite_store.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");

function withDb(fn: (db: DatabaseSync) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "cm-license-bind-"));
  try {
    const db = new DatabaseSync(join(dir, "app.db"));
    try {
      fn(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a valid file is active and the state follows the days after its end", () => {
  withDb((db) => {
    const signer = makeTestSigner();
    const file = signer.sign({
      install_id: readInstallId(db),
      modules: ["sso", "rbac"],
      expires_at: iso(END),
    });
    const bound = bindLicense(db, file, START, signer.keys);
    assert.ok(bound.ok);
    assert.equal(bound.state.status, "active");
    assert.deepEqual(bound.state.modules, ["sso", "rbac"]);
    const at = (when: number) => readLicenseState(db, when, signer.keys);
    assert.equal(at(END + 2 * DAY).status, "expired-grace");
    assert.equal(at(END + 3 * DAY).status, "expired-warn");
    assert.equal(at(END + 7 * DAY).status, "extension");
    assert.equal(at(END + 29 * DAY).status, "extension");
    assert.equal(at(END + 30 * DAY).status, "free");
  });
});

test("a clock set back does not give the time back", () => {
  withDb((db) => {
    const signer = makeTestSigner();
    const file = signer.sign({
      install_id: readInstallId(db),
      expires_at: iso(END),
    });
    assert.ok(bindLicense(db, file, START, signer.keys).ok);
    assert.equal(
      readLicenseState(db, END + 31 * DAY, signer.keys).status,
      "free",
    );
    const back = readLicenseState(db, START + DAY, signer.keys);
    assert.equal(back.status, "free");
    assert.ok(back.notes.includes("clock_went_back"));
  });
});

test("a refused file leaves the one in use, and a new valid file replaces it", () => {
  withDb((db) => {
    const signer = makeTestSigner();
    const id = readInstallId(db);
    const first = signer.sign({
      id: "lic-a",
      install_id: id,
      expires_at: iso(END),
    });
    assert.ok(bindLicense(db, first, START, signer.keys).ok);
    const refused = bindLicense(
      db,
      signer.tampered({ id: "lic-x" }),
      START,
      signer.keys,
    );
    assert.equal(refused.ok, false);
    assert.equal(
      readLicenseState(db, START + DAY, signer.keys).status,
      "active",
    );
    const second = signer.sign({
      id: "lic-b",
      install_id: id,
      expires_at: iso(END),
    });
    const replaced = bindLicense(db, second, START + DAY, signer.keys);
    assert.ok(replaced.ok && replaced.replaced);
    assert.equal(sqliteLicenseStore(db).getActive()?.licenseId, "lic-b");
    assert.equal(sqliteLicenseStore(db).history().length, 1);
  });
});

test("the check runs at once and never throws", () => {
  withDb((db) => {
    const seen: string[] = [];
    const check = startLicenseCheck({
      db: () => db,
      now: () => START,
      onState: (state) => seen.push(state.status),
    });
    check.stop();
    assert.deepEqual(seen, ["none"]);
    const broken = startLicenseCheck({
      db: () => {
        throw new Error("db gone");
      },
    });
    broken.stop();
  });
});
