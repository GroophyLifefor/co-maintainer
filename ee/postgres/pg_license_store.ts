/** The license store on PostgreSQL. The license runtime reads state in one
 * step, so this store loads both tables into memory when it is opened, answers
 * every read from there, and sends each write to the database in order.
 * `flush()` waits for the writes, and the caller flushes before the process
 * ends or another store opens the same database. */
import type {
  LicenseEvent,
  LicenseStore,
  StoredLicense,
} from "../license/runtime.ts";
import type { LicenseState, LicenseStatus } from "../license/state.ts";
import type { PgModule } from "./load_pg.ts";

type Pool = InstanceType<PgModule["Pool"]>;

const KEYS = {
  installId: "install_id",
  lastSeen: "last_seen",
  lastChecked: "last_checked",
  active: "active",
  lastGood: "last_good",
  lastStatus: "last_status",
} as const;

export type PgLicenseStore = LicenseStore & {
  events(): LicenseEvent[];
  history(): StoredLicense[];
  /** Resolves when every write so far is in the database. */
  flush(): Promise<void>;
};

export async function pgLicenseStore(pool: Pool): Promise<PgLicenseStore> {
  await pool.query(`CREATE TABLE IF NOT EXISTS license_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS license_log (
    id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    at BIGINT NOT NULL,
    body TEXT NOT NULL
  )`);
  const kv = new Map<string, unknown>();
  const kvRows = (await pool.query("SELECT key, value FROM license_kv"))
    .rows as { key: string; value: string }[];
  for (const row of kvRows) kv.set(row.key, JSON.parse(row.value));
  const log: { kind: string; body: unknown }[] = [];
  const logRows = (
    await pool.query("SELECT kind, body FROM license_log ORDER BY id")
  ).rows as { kind: string; body: string }[];
  for (const row of logRows) {
    log.push({ kind: row.kind, body: JSON.parse(row.body) });
  }

  let queue: Promise<unknown> = Promise.resolve();
  let failure: unknown;
  const enqueue = (text: string, values: unknown[]): void => {
    queue = queue
      .then(() => pool.query(text, values))
      .catch((error) => {
        failure ??= error;
      });
  };
  const read = <T>(key: string): T | undefined => kv.get(key) as T | undefined;
  const write = (key: string, value: unknown): void => {
    kv.set(key, value);
    enqueue(
      `INSERT INTO license_kv (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)],
    );
  };
  const append = (kind: string, at: number, body: unknown): void => {
    log.push({ kind, body });
    enqueue("INSERT INTO license_log (kind, at, body) VALUES ($1, $2, $3)", [
      kind,
      at,
      JSON.stringify(body),
    ]);
  };
  const logged = <T>(kind: string): T[] =>
    log.filter((row) => row.kind === kind).map((row) => row.body as T);

  return {
    getInstallId: () => read<string>(KEYS.installId),
    setInstallId: (id) => write(KEYS.installId, id),
    getLastSeen: () => read<number>(KEYS.lastSeen),
    setLastSeen: (at) => write(KEYS.lastSeen, at),
    getLastChecked: () => read<number>(KEYS.lastChecked),
    setLastChecked: (at) => write(KEYS.lastChecked, at),
    getActive: () => read<StoredLicense>(KEYS.active),
    setActive: (file) => write(KEYS.active, file),
    pushHistory: (file) => append("history", file.loadedAt, file),
    getLastGood: () => read<LicenseState>(KEYS.lastGood),
    setLastGood: (state) => write(KEYS.lastGood, state),
    getLastStatus: () => read<LicenseStatus>(KEYS.lastStatus),
    setLastStatus: (status) => write(KEYS.lastStatus, status),
    appendEvent: (event) => append("event", event.at, event),
    events: () => logged<LicenseEvent>("event"),
    history: () => logged<StoredLicense>("history"),
    flush: async () => {
      await queue;
      if (failure !== undefined) {
        const error = failure;
        failure = undefined;
        throw error;
      }
    },
  };
}
