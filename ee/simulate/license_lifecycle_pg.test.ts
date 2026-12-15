/** The license life of `license_lifecycle.test.ts` on PostgreSQL. It runs only
 * when `CM_TEST_PG_URL` points at a throwaway database and the `pg` package is
 * installed, as in the enterprise image. Each run works in its own schema and
 * drops it at the end. Every step closes the connection and opens a new one,
 * as a restart does. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { currentLicense, installId, loadLicense } from "../license/runtime.ts";
import { loadPg } from "../postgres/load_pg.ts";
import { pgLicenseStore } from "../postgres/pg_license_store.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const FIRST_END = Date.parse("2028-03-01T00:00:00Z");
const SECOND_END = Date.parse("2029-03-01T00:00:00Z");
const PG_URL = process.env.CM_TEST_PG_URL;

test(
  "a license is renewed with one module less and then left to end, across restarts, on PostgreSQL",
  { skip: PG_URL ? false : "CM_TEST_PG_URL is not set" },
  async () => {
    const { Pool } = await loadPg();
    const schema = `cm_sim_${randomBytes(4).toString("hex")}`;
    const url = new URL(PG_URL as string);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const admin = new Pool({ connectionString: PG_URL as string });
    let pool: InstanceType<typeof Pool> | undefined;
    const restart = async () => {
      if (pool) await pool.end();
      pool = new Pool({ connectionString: url.toString() });
      return pgLicenseStore(pool);
    };
    // Flushes the writes of a step before the connection is closed.
    const step = async <T>(
      work: (store: Awaited<ReturnType<typeof restart>>) => T,
    ): Promise<T> => {
      const store = await restart();
      const result = work(store);
      await store.flush();
      return result;
    };
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      const signer = makeTestSigner();
      const id = await step((store) => installId(store));
      const first = signer.sign({
        id: "lic-one",
        install_id: id,
        modules: ["sso", "rbac", "audit"],
        expires_at: iso(FIRST_END),
      });
      assert.equal(
        (await step((s) => loadLicense(s, signer.keys, first, START))).ok,
        true,
      );

      const at = (when: number) =>
        step((s) => currentLicense(s, signer.keys, when));
      const active = await at(START + DAY);
      assert.equal(active.status, "active");
      assert.deepEqual(active.modules, ["sso", "rbac", "audit"]);

      assert.equal((await at(FIRST_END + 1)).status, "expired-grace");
      assert.equal((await at(FIRST_END + 3 * DAY)).status, "expired-warn");

      const renewal = signer.sign({
        id: "lic-two",
        install_id: id,
        modules: ["sso", "rbac"],
        not_before: iso(START),
        expires_at: iso(SECOND_END),
      });
      assert.deepEqual(
        await step((s) =>
          loadLicense(s, signer.keys, renewal, FIRST_END + 5 * DAY),
        ),
        { ok: true, licenseId: "lic-two", replaced: true },
      );
      const renewed = await at(FIRST_END + 6 * DAY);
      assert.equal(renewed.status, "active");
      assert.deepEqual(renewed.modules, ["sso", "rbac"]);

      assert.equal((await at(SECOND_END + 10 * DAY)).status, "extension");
      const free = await at(SECOND_END + 31 * DAY);
      assert.equal(free.status, "free");
      assert.deepEqual(free.modules, []);

      const store = await restart();
      assert.equal(store.getActive()?.licenseId, "lic-two");
      assert.deepEqual(
        store.history().map((file) => file.licenseId),
        ["lic-one"],
      );
      assert.deepEqual(
        store
          .events()
          .filter((event) => event.kind === "state_changed")
          .map((event) => event.detail),
        [
          "(first) -> active",
          "active -> expired-grace",
          "expired-grace -> expired-warn",
          "expired-warn -> active",
          "active -> extension",
          "extension -> free",
        ],
      );

      const later = signer.sign({
        id: "lic-three",
        install_id: id,
        modules: ["sso"],
        not_before: iso(SECOND_END),
        expires_at: iso(SECOND_END + 365 * DAY),
      });
      assert.equal(
        (
          await step((s) =>
            loadLicense(s, signer.keys, later, SECOND_END + 40 * DAY),
          )
        ).ok,
        true,
      );
      const back = await at(SECOND_END + 41 * DAY);
      assert.equal(back.status, "active");
      assert.deepEqual(back.modules, ["sso"]);
    } finally {
      // Each cleanup step runs even when an earlier one fails.
      try {
        if (pool) await pool.end();
      } finally {
        try {
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          await admin.end();
        }
      }
    }
  },
);
