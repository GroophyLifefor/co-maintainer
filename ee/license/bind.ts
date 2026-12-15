/** Binds a license file to this installation and keeps it checked.
 *
 * `bindLicense` is what `set --license` runs: it takes a file into use on the
 * installation's own database, so the install id, the one active file and the
 * latest time seen all stay with the data. `startLicenseCheck` is what `serve`
 * runs: the check once at start and then every day. Reviews never wait on
 * either, and a check that fails changes nothing. */
import { LICENSE_KEYS } from "./keys.ts";
import { verifyLicenseFile, type PublicKeys } from "./format.ts";
import { rightsReduction, type Reduction } from "./reduction.ts";
import {
  CHECK_EVERY_MS,
  currentLicense,
  dailyCheck,
  installId,
  loadLicense,
  type LoadResult,
} from "./runtime.ts";
import type { LicenseStore } from "./runtime.ts";
import { sqliteLicenseStore } from "./sqlite_store.ts";
import { evaluateLicense, nextLastSeen, type LicenseState } from "./state.ts";

/** The part of a database the license store needs. */
type Db = Parameters<typeof sqliteLicenseStore>[0];

export type BindResult =
  | {
      ok: true;
      installId: string;
      replaced: boolean;
      state: LicenseState;
      /** What the file took away, when it was confirmed. */
      reductions: Reduction[];
    }
  | { ok: false; reason: Extract<LoadResult, { ok: false }>["reason"] }
  /** The file gives less than the one in use and was not confirmed. Nothing
   * changed. */
  | { ok: false; reason: "needs_confirmation"; reductions: Reduction[] };

/** What a file would take away from the one in use, without loading it. A
 * file that does not verify has nothing to compare and answers none. */
export function previewReductions(
  db: Db,
  text: string,
  keys: PublicKeys = LICENSE_KEYS,
): Reduction[] {
  return previewReductionsOn(sqliteLicenseStore(db), text, keys);
}

/** The same on any license store, so the SQLite and PostgreSQL stores run one
 * set of rules. */
export function previewReductionsOn(
  store: LicenseStore,
  text: string,
  keys: PublicKeys = LICENSE_KEYS,
): Reduction[] {
  const next = verifyLicenseFile(text, keys);
  if (!next.ok) return [];
  const active = store.getActive();
  const before = active ? verifyLicenseFile(active.text, keys) : undefined;
  return rightsReduction(
    before?.ok ? before.payload : undefined,
    next.payload,
    installId(store),
  );
}

export function bindLicense(
  db: Db,
  text: string,
  now: number,
  keys: PublicKeys = LICENSE_KEYS,
  options: { confirmReduction?: boolean } = {},
): BindResult {
  return bindLicenseOn(sqliteLicenseStore(db), text, now, keys, options);
}

export function bindLicenseOn(
  store: LicenseStore,
  text: string,
  now: number,
  keys: PublicKeys = LICENSE_KEYS,
  options: { confirmReduction?: boolean } = {},
): BindResult {
  const reductions = previewReductionsOn(store, text, keys);
  if (reductions.length > 0 && !options.confirmReduction) {
    store.appendEvent({
      at: now,
      kind: "refused",
      detail: "needs_confirmation",
    });
    return { ok: false, reason: "needs_confirmation", reductions };
  }
  const loaded: LoadResult = loadLicense(store, keys, text, now);
  if (!loaded.ok) return { ok: false, reason: loaded.reason };
  if (reductions.length > 0) {
    store.appendEvent({
      at: now,
      kind: "reduction_confirmed",
      detail: reductions.map((item) => item.kind).join(", "),
    });
  }
  return {
    ok: true,
    installId: installId(store),
    replaced: loaded.replaced,
    state: currentLicense(store, keys, now),
    reductions,
  };
}

/** This installation's id, made on first use. */
export function readInstallId(db: Db): string {
  return installId(sqliteLicenseStore(db));
}

/** The state now, worked out from the database. */
export function readLicenseState(
  db: Db,
  now: number,
  keys: PublicKeys = LICENSE_KEYS,
): LicenseState {
  return currentLicense(sqliteLicenseStore(db), keys, now);
}

/** `readLicenseState` on any license store. */
export function readLicenseStateOn(
  store: LicenseStore,
  now: number,
  keys: PublicKeys = LICENSE_KEYS,
): LicenseState {
  return currentLicense(store, keys, now);
}

/** The state now, worked out from what is stored and written nowhere, so a
 * page that only shows it can ask on every request. A file that no longer
 * reads gives the last state that read well, with its note, as the daily check
 * does. Never throws. */
export function peekLicenseState(
  db: Db,
  now: number,
  keys: PublicKeys = LICENSE_KEYS,
): LicenseState | undefined {
  try {
    const store = sqliteLicenseStore(db);
    const active = store.getActive();
    const state = evaluateLicense({
      file: active ? verifyLicenseFile(active.text, keys) : undefined,
      installId: store.getInstallId() ?? "",
      now,
      lastSeen: nextLastSeen(store.getLastSeen(), now),
    });
    if (state.status === "invalid") {
      const good = store.getLastGood();
      if (good) {
        return {
          ...good,
          notes: good.notes.includes("invalid_file")
            ? good.notes
            : [...good.notes, "invalid_file"],
        };
      }
    }
    return state;
  } catch {
    return undefined;
  }
}

export type LicenseCheck = { stop(): void };

/** Checks at once and then once a day, with the timer not holding the process
 * open. `onState` hears each result, `onError` hears a failure. */
export function startLicenseCheck(options: {
  db: () => Db;
  now?: () => number;
  keys?: PublicKeys;
  everyMs?: number;
  onState?: (state: LicenseState) => void;
  onError?: (error: unknown) => void;
}): LicenseCheck {
  const now = options.now ?? Date.now;
  const keys = options.keys ?? LICENSE_KEYS;
  const run = () => {
    try {
      const state = dailyCheck(sqliteLicenseStore(options.db()), keys, now());
      if (state) options.onState?.(state);
    } catch (error) {
      options.onError?.(error);
    }
  };
  run();
  const timer = setInterval(run, options.everyMs ?? CHECK_EVERY_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
