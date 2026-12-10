/** The way back from PostgreSQL to SQLite, for an installation that drops to
 * the free product. Everything the PostgreSQL store keeps is copied row for
 * row into the same two tables of `app.db`. Run it with the server stopped.
 *
 * The copy is one transaction, and a database that already holds license rows
 * is refused, so nothing is overwritten and a failed run changes nothing. */
import { sqliteLicenseStore } from "../license/sqlite_store.ts";
import type { PgModule } from "./load_pg.ts";

type Pool = InstanceType<PgModule["Pool"]>;
type Db = Parameters<typeof sqliteLicenseStore>[0];

export type Copied = { values: number; logEntries: number };

export async function copyLicenseToSqlite(
  pool: Pool,
  db: Db,
): Promise<Copied> {
  const values = (await pool.query("SELECT key, value FROM license_kv"))
    .rows as { key: string; value: string }[];
  // BIGINT columns arrive as strings.
  const log = (
    await pool.query("SELECT id, kind, at, body FROM license_log ORDER BY id")
  ).rows as { id: string; kind: string; at: string; body: string }[];

  // Opening the store makes the tables.
  sqliteLicenseStore(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    refuseUsedTarget(db);
    const addValue = db.prepare(
      "INSERT INTO license_kv (key, value) VALUES (?, ?)",
    );
    for (const row of values) addValue.run(row.key, row.value);
    const addEntry = db.prepare(
      "INSERT INTO license_log (id, kind, at, body) VALUES (?, ?, ?, ?)",
    );
    for (const row of log) {
      addEntry.run(Number(row.id), row.kind, Number(row.at), row.body);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { values: values.length, logEntries: log.length };
}

function refuseUsedTarget(db: Db): void {
  const used = db
    .prepare(
      "SELECT 1 FROM license_kv UNION ALL SELECT 1 FROM license_log LIMIT 1",
    )
    .get();
  if (used !== undefined) {
    throw new Error(
      "The SQLite database already holds license data. Nothing was copied.",
    );
  }
}
