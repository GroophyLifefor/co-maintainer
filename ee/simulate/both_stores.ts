/** Runs one scenario on SQLite and again on PostgreSQL. The scenario gets a
 * `Env` that hides the database: `step` closes the connection, opens a new one
 * as a restart does, and hands over a fresh license store. The PostgreSQL run
 * needs `CM_TEST_PG_URL` (a throwaway database) and the `pg` package, and is
 * skipped with a reason when either is missing. Each PostgreSQL run works in
 * its own schema and drops it at the end. */
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  /** Copies the database as it is now and answers how to put the copy back. */
  backup(): Promise<() => Promise<void>>;
  /** The database is gone, with no copy: the next step starts an empty one. */
  lose(): Promise<void>;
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
    if (error instanceof PgMissingError)
      return "the pg package is not installed";
  }
  return false;
}

export const PG_SKIP = await postgresSkip();

async function sqliteEnv(work: (env: Env) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cm-sim-"));
  const volume = join(dir, "data");
  const path = join(volume, "app.db");
  mkdirSync(volume);
  const removeVolume = () => rmSync(volume, { recursive: true, force: true });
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
      backup: async () => {
        const copy = mkdtempSync(join(dir, "copy-"));
        cpSync(volume, copy, { recursive: true });
        return async () => {
          removeVolume();
          cpSync(copy, volume, { recursive: true });
        };
      },
      lose: async () => {
        removeVolume();
        mkdirSync(volume);
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Pool = InstanceType<Awaited<ReturnType<typeof loadPg>>["Pool"]>;

/** A schema of its own on the throwaway server, dropped at the end. `connect`
 * opens a new pool on it, and `recreate` empties it. */
export async function inPostgresSchema(
  work: (db: {
    connect: () => Pool;
    recreate: () => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const { Pool } = await loadPg();
  const schema = `cm_sim_${randomBytes(4).toString("hex")}`;
  const url = new URL(PG_URL as string);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const admin = new Pool({ connectionString: PG_URL as string });
  const drop = () => admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await work({
      connect: () => new Pool({ connectionString: url.toString() }),
      recreate: async () => {
        await drop();
        await admin.query(`CREATE SCHEMA ${schema}`);
      },
    });
  } finally {
    try {
      await drop();
    } finally {
      await admin.end();
    }
  }
}

const PG_TABLES = ["license_kv", "license_log", "reviews"] as const;

async function createPgTables(pool: Pool): Promise<void> {
  await pgLicenseStore(pool);
  await pool.query(
    "CREATE TABLE IF NOT EXISTS reviews (id SERIAL PRIMARY KEY, repo TEXT, pr INTEGER, body TEXT)",
  );
}

async function postgresEnv(work: (env: Env) => Promise<void>): Promise<void> {
  await inPostgresSchema(async ({ connect, recreate }) => {
    const withPool = async <T>(fn: (pool: Pool) => Promise<T>) => {
      const pool = connect();
      try {
        return await fn(pool);
      } finally {
        await pool.end();
      }
    };
    await work({
      database: "postgres",
      step: (fn) =>
        withPool(async (pool) => {
          const store = await pgLicenseStore(pool);
          const result = fn(store);
          await store.flush();
          return result;
        }),
      seedReviews: (count) =>
        withPool(async (pool) => {
          await createPgTables(pool);
          for (let pr = 1; pr <= count; pr++) {
            await pool.query(
              "INSERT INTO reviews (repo, pr, body) VALUES ($1, $2, $3)",
              ["acme/app", pr, `review ${pr}`],
            );
          }
        }),
      reviews: () =>
        withPool(
          async (pool) =>
            (
              await pool.query(
                "SELECT id, repo, pr, body FROM reviews ORDER BY id",
              )
            ).rows as Review[],
        ),
      backup: () =>
        withPool(async (pool) => {
          await createPgTables(pool);
          const copy = new Map<string, unknown[]>();
          for (const table of PG_TABLES) {
            copy.set(
              table,
              (await pool.query(`SELECT * FROM ${table}`)).rows,
            );
          }
          return async () => {
            await recreate();
            await withPool(async (target) => {
              await createPgTables(target);
              for (const [table, rows] of copy) {
                await target.query(
                  `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1)`,
                  [JSON.stringify(rows)],
                );
              }
              // The copied ids do not move the sequences.
              for (const table of ["license_log", "reviews"]) {
                await target.query(
                  `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE(MAX(id), 0) + 1, false) FROM ${table}`,
                );
              }
            });
          };
        }),
      lose: recreate,
    });
  });
}

/** Registers `title` twice, once per database. */
export function bothStores(
  title: string,
  scenario: (env: Env) => Promise<void>,
): void {
  test(`${title} (sqlite)`, () => sqliteEnv(scenario));
  test(`${title} (postgres)`, { skip: PG_SKIP }, () => postgresEnv(scenario));
}
