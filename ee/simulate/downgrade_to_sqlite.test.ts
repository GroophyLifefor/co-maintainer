/** The drop to free from PostgreSQL: the license life ends there, the data
 * goes back to `app.db`, and the installation carries on from the same state.
 * Needs `CM_TEST_PG_URL` and the `pg` package, like the other PostgreSQL runs. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  bindLicense,
  bindLicenseOn,
  readLicenseState,
  readLicenseStateOn,
} from "../license/bind.ts";
import { installId } from "../license/runtime.ts";
import { sqliteLicenseStore } from "../license/sqlite_store.ts";
import { pgLicenseStore } from "../postgres/pg_license_store.ts";
import { copyLicenseToSqlite } from "../postgres/to_sqlite.ts";
import { inPostgresSchema, PG_SKIP } from "./both_stores.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");

test(
  "the drop to free takes the data from PostgreSQL back to SQLite with nothing lost",
  { skip: PG_SKIP },
  () =>
    inPostgresSchema(async ({ connect }) => {
      const dir = mkdtempSync(join(tmpdir(), "cm-downgrade-"));
      const pool = connect();
      let db: DatabaseSync | undefined;
      try {
        const signer = makeTestSigner();
        const store = await pgLicenseStore(pool);
        const id = installId(store);
        const first = signer.sign({
          id: "lic-one",
          install_id: id,
          modules: ["sso", "rbac"],
          expires_at: iso(END),
        });
        assert.ok(bindLicenseOn(store, first, START, signer.keys).ok);
        // A second file, so there is a replaced one to carry over.
        const second = signer.sign({
          id: "lic-two",
          install_id: id,
          modules: ["sso", "rbac", "audit"],
          expires_at: iso(END),
        });
        assert.ok(bindLicenseOn(store, second, START + DAY, signer.keys).ok);
        const fallen = readLicenseStateOn(store, END + 31 * DAY, signer.keys);
        assert.equal(fallen.status, "free");
        await store.flush();

        db = new DatabaseSync(join(dir, "app.db"));
        const copied = await copyLicenseToSqlite(pool, db);

        const rows = async (sql: string) =>
          (await pool.query(sql)).rows as Record<string, unknown>[];
        const local = (sql: string) =>
          db!
            .prepare(sql)
            .all()
            .map((row) => ({ ...row }));
        const values = "SELECT key, value FROM license_kv ORDER BY key";
        assert.deepEqual(local(values), await rows(values));
        const log = "SELECT id, kind, at, body FROM license_log ORDER BY id";
        assert.deepEqual(
          local(log),
          (await rows(log)).map((row) => ({
            ...row,
            id: Number(row.id),
            at: Number(row.at),
          })),
        );
        assert.equal(copied.logEntries, local(log).length);
        assert.equal(copied.values, local(values).length);

        // A second run finds data there and changes nothing.
        const before = local(log);
        await assert.rejects(copyLicenseToSqlite(pool, db), /already holds/);
        assert.deepEqual(local(log), before);

        // The product goes on from SQLite: free, the same installation, the
        // same history, and a new file brings a module back.
        assert.equal(
          readLicenseState(db, END + 32 * DAY, signer.keys).status,
          "free",
        );
        assert.equal(installId(sqliteLicenseStore(db)), id);
        assert.deepEqual(
          sqliteLicenseStore(db)
            .history()
            .map((file) => file.licenseId),
          ["lic-one"],
        );
        const later = signer.sign({
          id: "lic-three",
          install_id: id,
          modules: ["sso"],
          not_before: iso(END),
          expires_at: iso(END + 365 * DAY),
        });
        assert.ok(
          bindLicense(db, later, END + 40 * DAY, signer.keys, {
            confirmReduction: true,
          }).ok,
        );
        assert.deepEqual(
          readLicenseState(db, END + 41 * DAY, signer.keys).modules,
          ["sso"],
        );
      } finally {
        try {
          db?.close();
          await pool.end();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }),
);
