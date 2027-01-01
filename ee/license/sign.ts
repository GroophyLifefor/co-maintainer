/** Signs a license file and records it in the license ledger. Meant to be run
 * on the machine that holds the private key, never on a server. The product
 * itself only verifies (see `format.ts`).
 *
 *   node ee/license/sign.ts --key PRIVATE.pem --kid k-1 --kind enterprise \
 *     --customer-id acme --customer-name "Acme Inc" --install-id INSTALL_ID \
 *     --seats 40 --modules sso,rbac --not-before 2027-01-01T00:00:00Z \
 *     --expires 2028-01-01T00:00:00Z --out acme.license --ledger ledger.jsonl
 *
 * It reads the private key file and writes the license file and one ledger
 * line. The private key is never printed, copied or put in an error message.
 * The file is checked with the matching public key before anything is
 * written. The ledger is append-only, one JSON line per license, each line
 * carrying the hash of the line before it, so an edited or removed line shows
 * as long as a line follows it. The last line is covered by the head the
 * command prints: keep it elsewhere and pass it back as `--head`.
 * No price, discount or payment plan goes into the file or the ledger. */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LICENSE_PREFIX,
  LICENSE_VERSION,
  parseUtc,
  verifyLicenseFile,
  type LicenseKind,
  type LicensePayload,
} from "./format.ts";

export type SignInput = {
  kid: string;
  kind: LicenseKind;
  customerId: string;
  customerName: string;
  installId: string;
  seats: number;
  modules: string[];
  notBefore: string;
  expiresAt: string;
  /** Defaults to a new random id. */
  id?: string;
  /** Defaults to now. */
  issuedAt?: string;
};

export type LedgerEntry = {
  n: number;
  id: string;
  kid: string;
  kind: LicenseKind;
  customer_id: string;
  customer_name: string;
  install_id: string;
  seats: number;
  modules: string[];
  issued_at: string;
  not_before: string;
  expires_at: string;
  /** SHA-256 of the license file text. */
  file_sha256: string;
  /** SHA-256 of the previous ledger line, or 64 zeros for the first. */
  prev: string;
};

export const LEDGER_START = "0".repeat(64);

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

function utcNow(): string {
  return new Date().toISOString().slice(0, 19) + "Z";
}

function privateKeyFrom(pem: string) {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("type");
    return key;
  } catch {
    // The reason is not passed on: it could quote the file.
    throw new Error(
      "the file is not an unencrypted Ed25519 private key in PEM form",
    );
  }
}

/** The license file text for the input, checked against the key's own public
 * half before it is returned. */
export function signLicense(
  privatePem: string,
  input: SignInput,
): { text: string; payload: LicensePayload } {
  const key = privateKeyFrom(privatePem);
  const issuedAt = input.issuedAt ?? utcNow();
  for (const [name, value] of [
    ["issued_at", issuedAt],
    ["not_before", input.notBefore],
    ["expires_at", input.expiresAt],
  ] as const) {
    if (parseUtc(value) === undefined) {
      throw new Error(`${name} must be a UTC time like 2027-01-31T00:00:00Z`);
    }
  }
  if (
    (parseUtc(input.expiresAt) as number) <
    (parseUtc(input.notBefore) as number)
  ) {
    throw new Error("expires_at is before not_before");
  }
  if (!Number.isInteger(input.seats) || input.seats < 0) {
    throw new Error("seats must be a whole number, 0 or more");
  }
  const payload: LicensePayload = {
    v: LICENSE_VERSION,
    id: input.id ?? randomUUID(),
    kid: input.kid,
    kind: input.kind,
    customer: { id: input.customerId, name: input.customerName },
    install_id: input.installId,
    seats: input.seats,
    modules: [...new Set(input.modules)],
    issued_at: issuedAt,
    not_before: input.notBefore,
    expires_at: input.expiresAt,
  };
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const signature = sign(
    null,
    Buffer.concat([Buffer.from(LICENSE_PREFIX, "utf8"), bytes]),
    key,
  );
  const text = `${bytes.toString("base64url")}.${signature.toString("base64url")}`;
  const publicPem = String(
    createPublicKey(key).export({ type: "spki", format: "pem" }),
  );
  const checked = verifyLicenseFile(text, { [input.kid]: publicPem });
  if (!checked.ok) {
    throw new Error(
      `the signed file does not verify: ${checked.reason}${checked.detail ? ` (${checked.detail})` : ""}`,
    );
  }
  return { text, payload: checked.payload };
}

/** The one name a file has however it is spelled: the real path when it
 * exists, the target of a link that points nowhere yet, or the real folder and
 * the file name when it does not exist at all. Two runs that spell the ledger
 * differently take the same lock. */
export function canonicalPath(path: string, depth = 0): string {
  try {
    return realpathSync(path);
  } catch {
    // The file is not there (yet).
  }
  try {
    if (depth < 8 && lstatSync(path).isSymbolicLink()) {
      return canonicalPath(
        resolve(dirname(path), readlinkSync(path)),
        depth + 1,
      );
    }
  } catch {
    // Not a link either.
  }
  return join(realpathSync(dirname(resolve(path))), basename(path));
}

/** Reads a regular file as text, and throws when it is not a regular file or
 * holds more than `maxBytes`. Never buffers more than `maxBytes` plus one
 * byte: a size reported by the file system (0 for /dev/zero) is not trusted. */
export function readBounded(path: string, maxBytes: number): string {
  if (!statSync(path).isFile()) throw new Error("not a regular file");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) throw new Error("the file is too large to read");
    return buffer.subarray(0, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The most a ledger file may hold. A ledger has one line per license, so
 * this is far more than it will ever need, and signing never reads more. */
export const MAX_LEDGER_BYTES = 5_000_000;
/** The most entries a ledger may hold, checked before any line is parsed. */
export const MAX_LEDGER_ENTRIES = 50_000;
/** The most a private key file may hold. */
const MAX_KEY_BYTES = 10_000;

/** Reads a ledger file's lines and checks the chain. Throws with the line
 * number where the chain breaks. Returns the entries and the hash of the last
 * line (the head).
 *
 * A chain only shows an edit that has a line after it. The last line has none,
 * so edits or removals at the tail pass unless the head is kept somewhere else:
 * the command prints the new head after every license, and `expectedHead` is
 * that value from the last run. */
export function readLedger(
  text: string,
  expectedHead?: string,
): { entries: LedgerEntry[]; head: string } {
  if (Buffer.byteLength(text) > MAX_LEDGER_BYTES) {
    throw new Error("the ledger file is too large to read");
  }
  // Count line breaks first so an over-long file is refused before any split.
  let breaks = 0;
  for (
    let at = text.indexOf("\n");
    at !== -1;
    at = text.indexOf("\n", at + 1)
  ) {
    if (++breaks > MAX_LEDGER_ENTRIES + 1) {
      throw new Error("the ledger has too many entries to read");
    }
  }
  const lines = text.split("\n").filter((line) => line !== "");
  if (lines.length > MAX_LEDGER_ENTRIES) {
    throw new Error("the ledger has too many entries to read");
  }
  const entries: LedgerEntry[] = [];
  let prev = LEDGER_START;
  lines.forEach((line, index) => {
    let entry: LedgerEntry;
    try {
      entry = JSON.parse(line) as LedgerEntry;
    } catch {
      throw new Error(`ledger line ${index + 1} is not JSON`);
    }
    if (entry.prev !== prev || entry.n !== index + 1) {
      throw new Error(`ledger chain breaks at line ${index + 1}`);
    }
    prev = sha256(line);
    entries.push(entry);
  });
  if (expectedHead !== undefined && expectedHead !== prev) {
    throw new Error(
      "the ledger does not end where it did last time (a line was edited or removed at the end)",
    );
  }
  return { entries, head: prev };
}

/** The next ledger line for a signed license, and the ledger text with it. */
export function appendLedger(
  ledgerText: string,
  payload: LicensePayload,
  fileText: string,
  expectedHead?: string,
): { line: string; entry: LedgerEntry; head: string } {
  const { entries } = readLedger(ledgerText, expectedHead);
  // The last line commits to nothing after it, so a ledger that already holds
  // lines is only appended to against the head kept outside it.
  if (entries.length > 0 && expectedHead === undefined) {
    throw new Error(
      "the ledger already holds licenses: pass the head the last run printed (--head HASH)",
    );
  }
  if (entries.some((entry) => entry.id === payload.id)) {
    throw new Error(`license id ${payload.id} is already in the ledger`);
  }
  const lines = ledgerText.split("\n").filter((line) => line !== "");
  const last = lines[lines.length - 1];
  const entry: LedgerEntry = {
    n: entries.length + 1,
    id: payload.id,
    kid: payload.kid,
    kind: payload.kind,
    customer_id: payload.customer.id,
    customer_name: payload.customer.name,
    install_id: payload.install_id,
    seats: payload.seats,
    modules: payload.modules,
    issued_at: payload.issued_at,
    not_before: payload.not_before,
    expires_at: payload.expires_at,
    file_sha256: sha256(fileText),
    prev: last === undefined ? LEDGER_START : sha256(last),
  };
  const line = JSON.stringify(entry);
  return { line, entry, head: sha256(line) };
}

function parseArgs(argv: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error(`bad argument near ${name ?? "the end"}`);
    }
    map.set(name.slice(2), value);
  }
  return map;
}

/** The value of a required argument. */
type Need = (name: string) => string;

/** Reads the command line and checks the kind and the three paths. */
function readArguments(argv: string[]) {
  const args = parseArgs(argv);
  const need: Need = (name) => {
    const value = args.get(name);
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const kind = need("kind");
  if (!["enterprise", "trial", "staging"].includes(kind)) {
    throw new Error("--kind is enterprise, trial or staging");
  }
  const keyPath = need("key");
  const outPath = need("out");
  const ledgerPath = need("ledger");
  // Three different files: writing the license over the ledger or the key
  // would destroy one of them.
  const resolved = [keyPath, outPath, ledgerPath].map((path) =>
    canonicalPath(path),
  );
  if (new Set(resolved).size !== 3) {
    throw new Error("--key, --out and --ledger must be three different files");
  }
  return {
    args,
    need,
    kind: kind as LicenseKind,
    keyPath,
    outPath,
    ledgerPath,
  };
}

function readPrivateKey(keyPath: string): string {
  try {
    // A PEM key is a few hundred bytes: only a regular file up to the limit
    // is read.
    return readBounded(keyPath, MAX_KEY_BYTES);
  } catch {
    throw new Error("cannot read the key file");
  }
}

function buildSignInput(
  args: Map<string, string>,
  need: Need,
  kind: LicenseKind,
): SignInput {
  const input: SignInput = {
    kid: need("kid"),
    kind,
    customerId: need("customer-id"),
    customerName: need("customer-name"),
    installId: need("install-id"),
    seats: Number(need("seats")),
    modules: (args.get("modules") ?? "").split(",").filter((m) => m !== ""),
    notBefore: need("not-before"),
    expiresAt: need("expires"),
  };
  const id = args.get("id");
  if (id) input.id = id;
  return input;
}

/** One run at a time, from before the ledger is read to after the append:
 * two runs reading the same last line would both build a line that follows
 * it. */
function takeLedgerLock(ledgerPath: string) {
  // The lock is named after the real file, so a symlink to the ledger and
  // the ledger itself take the same lock.
  const lockPath = `${canonicalPath(ledgerPath)}.lock`;
  const lockToken = `${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(lockPath, lockToken, { flag: "wx" });
  } catch {
    throw new Error(`another run holds ${lockPath}, or it was left behind`);
  }
  return { lockPath, lockToken };
}

function readLedgerAndHead(ledgerPath: string, args: Map<string, string>) {
  // Only a regular file up to the limit is read, and never more than the
  // limit is buffered, whatever size the file says it has.
  const ledgerText = existsSync(ledgerPath)
    ? readBounded(ledgerPath, MAX_LEDGER_BYTES)
    : "";
  return { ledgerText, expectedHead: args.get("head") };
}

/** Adds the line to the ledger. When it cannot, removes the license file and
 * whatever part of the line was written, and throws. */
function writeLedgerLine(
  ledgerPath: string,
  ledgerText: string,
  line: string,
  outPath: string,
): void {
  const lengthBefore = existsSync(ledgerPath) ? statSync(ledgerPath).size : 0;
  try {
    const separator =
      ledgerText !== "" && !ledgerText.endsWith("\n") ? "\n" : "";
    const added = `${separator}${line}\n`;
    // A ledger the next run could not read would stop all signing.
    if (lengthBefore + Buffer.byteLength(added) > MAX_LEDGER_BYTES) {
      throw new Error("size");
    }
    appendFileSync(ledgerPath, added);
  } catch {
    // A license that is not in the ledger must not stay on disk, and a
    // line written in part must not stay in the ledger.
    rmSync(outPath, { force: true });
    try {
      if (existsSync(ledgerPath)) truncateSync(ledgerPath, lengthBefore);
    } catch {
      // Nothing more can be done: the next run will say where it breaks.
    }
    throw new Error("the ledger could not be written, nothing was kept");
  }
}

/** Signs the input and writes the license file and its ledger line. */
function signAndRecord(
  privatePem: string,
  input: SignInput,
  ledger: { ledgerText: string; expectedHead: string | undefined },
  outPath: string,
  ledgerPath: string,
) {
  const signed = signLicense(privatePem, input);
  // The file is written with a trailing newline, and the ledger records
  // the hash of the file as it is on disk.
  const fileText = `${signed.text}\n`;
  const next = appendLedger(
    ledger.ledgerText,
    signed.payload,
    fileText,
    ledger.expectedHead,
  );
  writeFileSync(outPath, fileText, { flag: "wx" });
  writeLedgerLine(ledgerPath, ledger.ledgerText, next.line, outPath);
  return { payload: signed.payload, entry: next.entry, head: next.head };
}

/** Removes the lock only when it is still ours. The lock is first renamed to
 * a name only this run uses (one atomic step), then read there. A lock
 * another signer made in between is put back with linkSync, which never
 * overwrites an existing file. */
function releaseLedgerLock(lockPath: string, lockToken: string): void {
  const tomb = `${lockPath}.${process.pid}.release`;
  try {
    renameSync(lockPath, tomb);
    if (readFileSync(tomb, "utf8") !== lockToken) {
      try {
        linkSync(tomb, lockPath);
      } catch {
        // A newer lock already exists, leave it alone.
      }
    }
    rmSync(tomb, { force: true });
  } catch {
    // Already gone.
  }
}

function main(): void {
  try {
    const { args, need, kind, keyPath, outPath, ledgerPath } = readArguments(
      process.argv.slice(2),
    );
    const privatePem = readPrivateKey(keyPath);
    if (existsSync(outPath)) throw new Error(`${outPath} already exists`);
    const input = buildSignInput(args, need, kind);
    const { lockPath, lockToken } = takeLedgerLock(ledgerPath);
    let written: ReturnType<typeof signAndRecord>;
    try {
      const ledger = readLedgerAndHead(ledgerPath, args);
      written = signAndRecord(privatePem, input, ledger, outPath, ledgerPath);
    } finally {
      releaseLedgerLock(lockPath, lockToken);
    }
    const { payload, entry, head } = written;
    console.log(`license ${payload.id} written to ${outPath}`);
    console.log(`ledger line ${entry.n} added to ${ledgerPath}`);
    console.log(`ledger head: ${head}`);
    console.log(
      "Keep the head somewhere other than the ledger: the next run needs it (--head HASH).",
    );
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
