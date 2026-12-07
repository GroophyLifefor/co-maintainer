/** Runs one scenario on SQLite and again on PostgreSQL. The scenario gets a
 * `Env` that hides the database: `step` closes the connection, opens a new one
 * as a restart does, and hands over a fresh license store. The PostgreSQL run
 * needs `CM_TEST_PG_URL` (a throwaway database) and the `pg` package, and is
 * skipped with a reason when either is missing. Each PostgreSQL run works in
 * its own schema and drops it at the end. */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  LicenseEvent,
  LicenseStore,
  StoredLicense,
} from "../license/runtime.ts";
import { sqliteLicenseStore } from "../license/sqlite_store.ts";
import { loadPg, PgMissingError } from "../postgres/load_pg.ts";
import { pgLicenseStore } from "../postgres/pg_license_store.ts";

export type SimStore = LicenseStore & {
  events(): LicenseEvent[];
  history(): StoredLicense[];
};

export type Review = { id: number; repo: string; pr: number; body: string };

export type Env = {
  readonly database: "sqlite" | "postgres";
  /** Opens a new connection, runs `work` on its license store, and makes
   * sure the writes are in the database before the next step. */
  step<T>(work: (store: SimStore) => T): Promise<T>;
  /** Adds the customer's own rows, the data a free fall must leave alone. */
  seedReviews(count: number): Promise<void>;
  /** The customer's rows, read through a new connection. */
  reviews(): Promise<Review[]>;
};

const PG_URL = process.env.CM_TEST_PG_URL;

/** Why the PostgreSQL run cannot happen on this machine, or false when it can.
 * A missing `pg` package skips the run like a missing URL does. Any other
 * load error is left to fail the run. */
async function postgresSkip(): Promise<string | false> {
  if (!PG_URL) return "CM_TEST_PG_URL is not set";
  try {
    await loadPg();
  } catch (error) {
    if (error instanceof PgMissingError) return "the pg package is not installed";
  }
  return false;
}

const PG_SKIP = await postgresSkip();

async function sqliteEnv(work: (env: Env) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cm-sim-"));
  const path = join(dir, "app.db");
  try {
    const withDb = async <T>(fn: (db: DatabaseSync) => T): Promise<T> => {
      const db = new DatabaseSync(path);
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    await work({
      database: "sqlite",
      step: (fn) => withDb((db) => fn(sqliteLicenseStore(db))),
      seedReviews: (count) =>
        withDb((db) => {
          db.exec(
            "CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY, repo TEXT, pr INTEGER, body TEXT)",
          );
          const insert = db.prepare(
            "INSERT INTO reviews (repo, pr, body) VALUES (?, ?, ?)",
          );
          for (let pr = 1; pr <= count; pr++) {
            insert.run("acme/app", pr, `review ${pr}`);
          }
        }),
      reviews: () =>
        withDb(
          (db) =>
            db
              .prepare("SELECT id, repo, pr, body FROM reviews ORDER BY id")
              .all() as Review[],
        ),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function postgresEnv(work: (env: Env) => Promise<void>): Promise<void> {
  const { Pool } = await loadPg();
  const schema = `cm_sim_${randomBytes(4).toString("hex")}`;
  const url = new URL(PG_URL as string);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const admin = new Pool({ connectionString: PG_URL as string });
  const connect = () => new Pool({ connectionString: url.toString() });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await work({
      database: "postgres",
      step: async (fn) => {
        const pool = connect();
        try {
          const store = await pgLicenseStore(pool);
          const result = fn(store);
          await store.flush();
          return result;
        } finally {
          await pool.end();
        }
      },
      seedReviews: async (count) => {
        const pool = connect();
        try {
          await pool.query(
            "CREATE TABLE IF NOT EXISTS reviews (id SERIAL PRIMARY KEY, repo TEXT, pr INTEGER, body TEXT)",
          );
          for (let pr = 1; pr <= count; pr++) {
            await pool.query(
              "INSERT INTO reviews (repo, pr, body) VALUES ($1, $2, $3)",
              ["acme/app", pr, `review ${pr}`],
            );
          }
        } finally {
          await pool.end();
        }
      },
      reviews: async () => {
        const pool = connect();
        try {
          return (
            await pool.query(
              "SELECT id, repo, pr, body FROM reviews ORDER BY id",
            )
          ).rows as Review[];
        } finally {
          await pool.end();
        }
      },
    });
  } finally {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
}

/** Registers `title` twice, once per database. */
export function bothStores(
  title: string,
  scenario: (env: Env) => Promise<void>,
): void {
  test(`${title} (sqlite)`, () => sqliteEnv(scenario));
  test(
    `${title} (postgres)`,
    { skip: PG_SKIP },
    () => postgresEnv(scenario),
  );
}
