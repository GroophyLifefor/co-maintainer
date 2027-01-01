import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, createPublicKey } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyLicenseFile } from "./format.ts";
import {
  appendLedger,
  canonicalPath,
  readBounded,
  MAX_LEDGER_BYTES,
  MAX_LEDGER_ENTRIES,
  LEDGER_START,
  readLedger,
  signLicense,
  type SignInput,
} from "./sign.ts";

const pair = generateKeyPairSync("ed25519");
const privatePem = String(
  pair.privateKey.export({ type: "pkcs8", format: "pem" }),
);
const publicPem = String(
  createPublicKey(pair.privateKey).export({ type: "spki", format: "pem" }),
);

const input: SignInput = {
  kid: "k-test",
  kind: "enterprise",
  customerId: "acme",
  customerName: "Acme Inc",
  installId: "install-1",
  seats: 40,
  modules: ["sso", "rbac", "sso"],
  notBefore: "2027-01-01T00:00:00Z",
  expiresAt: "2028-01-01T00:00:00Z",
  issuedAt: "2026-12-01T00:00:00Z",
};

test("a signed license verifies with the matching public key and keeps its fields", () => {
  const { text } = signLicense(privatePem, input);
  const result = verifyLicenseFile(text, { "k-test": publicPem });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.payload.seats, 40);
  assert.deepEqual(result.payload.modules, ["sso", "rbac"]);
  assert.equal(result.payload.install_id, "install-1");
  const other = generateKeyPairSync("ed25519").publicKey.export({
    type: "spki",
    format: "pem",
  });
  assert.equal(verifyLicenseFile(text, { "k-test": String(other) }).ok, false);
});

test("bad input is refused before anything is signed", () => {
  assert.throws(
    () =>
      signLicense(privatePem, { ...input, expiresAt: "2026-01-01T00:00:00Z" }),
    /before not_before/,
  );
  assert.throws(
    () => signLicense(privatePem, { ...input, notBefore: "tomorrow" }),
    /UTC time/,
  );
  assert.throws(
    () => signLicense(privatePem, { ...input, seats: -1 }),
    /seats/,
  );
  assert.throws(() => signLicense("not a key", input), /unencrypted Ed25519/);
});

test("the ledger chains lines, refuses a repeated id and shows an edited line", () => {
  let ledger = "";
  let kept: string | undefined;
  for (let i = 0; i < 3; i += 1) {
    const { text, payload } = signLicense(privatePem, {
      ...input,
      id: `lic-${i}`,
    });
    const next = appendLedger(ledger, payload, text, kept);
    ledger += `${next.line}\n`;
    kept = next.head;
  }
  // Once the ledger holds licenses, appending without the kept head is refused.
  const bare = signLicense(privatePem, { ...input, id: "lic-x" });
  assert.throws(
    () => appendLedger(ledger, bare.payload, bare.text),
    /pass the head/,
  );
  assert.equal(readLedger(ledger).entries.length, 3);
  const again = signLicense(privatePem, { ...input, id: "lic-1" });
  assert.throws(
    () => appendLedger(ledger, again.payload, again.text, kept),
    /already in the ledger/,
  );
  const head = readLedger(ledger).head;
  // The last line has no line after it: only the head kept elsewhere shows it.
  const lines = ledger.split("\n").filter((l) => l !== "");
  const tailEdited = `${lines.slice(0, 2).join("\n")}\n${lines[2]!.replace('"seats":40', '"seats":9')}\n`;
  const tailRemoved = `${lines.slice(0, 2).join("\n")}\n`;
  assert.equal(readLedger(tailEdited).entries.length, 3);
  assert.throws(() => readLedger(tailEdited, head), /does not end where/);
  assert.throws(() => readLedger(tailRemoved, head), /does not end where/);
  assert.equal(readLedger(ledger, head).entries.length, 3);
  const edited = ledger.replace('"seats":40', '"seats":400');
  assert.throws(() => readLedger(edited), /chain breaks at line 2/);
  const removed = ledger
    .split("\n")
    .filter((_, i) => i !== 1)
    .join("\n");
  assert.throws(() => readLedger(removed), /chain breaks at line 2/);
});

test("a ledger of multibyte text is bounded by its bytes, not its characters", () => {
  const wide = "é".repeat(2_600_000);
  assert.ok(wide.length < 5_000_000 && Buffer.byteLength(wide) > 5_000_000);
  assert.throws(() => readLedger(wide), /too large/);
});

test("a ledger with too many entries is rejected before it is parsed", () => {
  const many = "\n".repeat(MAX_LEDGER_ENTRIES + 1).replace(/\n/g, "x\n");
  assert.ok(Buffer.byteLength(many) < MAX_LEDGER_BYTES);
  assert.throws(() => readLedger(many), /too many entries/);
});

test("a ledger has one name however it is spelled, also before it exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-canon-"));
  try {
    const real = join(dir, "ledger.jsonl");
    const link = join(dir, "link.jsonl");
    symlinkSync(real, link);
    // Neither the ledger nor anything behind the link exists yet.
    assert.equal(canonicalPath(link), canonicalPath(real));
    writeFileSync(real, "");
    assert.equal(canonicalPath(link), canonicalPath(real));
    assert.equal(
      canonicalPath(join(dir, "sub", "..", "ledger.jsonl")),
      canonicalPath(real),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file is read with a bound, whatever size the file system reports", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-bound-"));
  try {
    const small = join(dir, "small.txt");
    writeFileSync(small, "abc");
    assert.equal(readBounded(small, 3), "abc");
    assert.throws(() => readBounded(small, 2), /too large/);
    // A folder and, where there is one, /dev/zero are not regular files.
    assert.throws(() => readBounded(dir, 10), /not a regular file/);
    if (existsSync("/dev/zero")) {
      assert.throws(() => readBounded("/dev/zero", 10), /not a regular file/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command writes the file and one ledger line, and never prints the key", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-"));
  try {
    const keyFile = join(dir, "private.pem");
    writeFileSync(keyFile, privatePem);
    const out = join(dir, "acme.license");
    const ledger = join(dir, "ledger.jsonl");
    const args = [
      "ee/license/sign.ts",
      "--key",
      keyFile,
      "--kid",
      "k-test",
      "--kind",
      "enterprise",
      "--customer-id",
      "acme",
      "--customer-name",
      "Acme Inc",
      "--install-id",
      "install-1",
      "--seats",
      "40",
      "--modules",
      "sso,rbac",
      "--not-before",
      "2027-01-01T00:00:00Z",
      "--expires",
      "2028-01-01T00:00:00Z",
      "--out",
      out,
      "--ledger",
      ledger,
    ];
    const stdout = execFileSync("node", args, { encoding: "utf8" });
    assert.match(stdout, /ledger line 1/);
    const head1 = /ledger head: ([0-9a-f]{64})/.exec(stdout)![1]!;
    assert.equal(stdout.includes("PRIVATE"), false);
    const file = readFileSync(out, "utf8");
    assert.equal(verifyLicenseFile(file, { "k-test": publicPem }).ok, true);
    assert.equal(readLedger(readFileSync(ledger, "utf8")).entries.length, 1);
    // Running it again must not overwrite the file or touch the ledger.
    const second = spawnSync("node", args, { encoding: "utf8" });
    assert.equal(second.status, 1);
    assert.match(second.stderr, /already exists/);
    assert.equal(readLedger(readFileSync(ledger, "utf8")).entries.length, 1);

    // The recorded hash is the hash of the license file as written.
    const recorded = readLedger(readFileSync(ledger, "utf8")).entries[0]!;
    assert.equal(
      recorded.file_sha256,
      createHash("sha256").update(file).digest("hex"),
    );
    // The license, the key and the ledger are three different files.
    const same = [...args];
    same[same.indexOf(out)] = ledger;
    const clash = spawnSync("node", same, { encoding: "utf8" });
    assert.equal(clash.status, 1);
    assert.match(clash.stderr, /three different files/);
    // A link that points at the output counts as the output.
    const aliasOut = join(dir, "alias-out.jsonl");
    const aliased = join(dir, "aliased.license");
    symlinkSync(aliased, aliasOut);
    const sameFile = [...args];
    sameFile[sameFile.indexOf(out)] = aliased;
    sameFile[sameFile.indexOf(ledger)] = aliasOut;
    const aliasRun = spawnSync("node", sameFile, { encoding: "utf8" });
    assert.equal(aliasRun.status, 1);
    assert.match(aliasRun.stderr, /three different files/);
    assert.equal(existsSync(aliased), false);
    // A key file that is far too large is refused unread.
    const bigKey = join(dir, "big.pem");
    writeFileSync(bigKey, "x".repeat(20_000));
    const big = [...args];
    big[big.indexOf(keyFile)] = bigKey;
    big[big.indexOf(out)] = join(dir, "big.license");
    const bigRun = spawnSync("node", big, { encoding: "utf8" });
    assert.equal(bigRun.status, 1);
    assert.match(bigRun.stderr, /cannot read the key file/);
    // A ledger whose last line has no newline still gets a new line, not a join.
    const bare = readFileSync(ledger, "utf8").trimEnd();
    writeFileSync(ledger, bare);
    const out2 = join(dir, "acme2.license");
    const args2 = [...args];
    args2[args2.indexOf(out)] = out2;
    const stdout2 = execFileSync("node", [...args2, "--head", head1], {
      encoding: "utf8",
    });
    const head = /ledger head: ([0-9a-f]{64})/.exec(stdout2)![1]!;
    assert.equal(readLedger(readFileSync(ledger, "utf8")).entries.length, 2);
    // Without the kept head a ledger that already holds licenses is not
    // appended to.
    const noHead = [...args2];
    noHead[noHead.indexOf(out2)] = join(dir, "acme-nohead.license");
    const refused = spawnSync("node", noHead, { encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /pass the head/);
    assert.equal(existsSync(join(dir, "acme-nohead.license")), false);
    // A left-behind lock stops the run and leaves file and ledger alone.
    writeFileSync(`${ledger}.lock`, "1");
    const out3 = join(dir, "acme3.license");
    const args3 = [...args];
    args3[args3.indexOf(out)] = out3;
    const locked = spawnSync("node", args3, { encoding: "utf8" });
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /holds/);
    assert.equal(existsSync(out3), false);
    rmSync(`${ledger}.lock`);
    // A symlink to the ledger takes the same lock as the ledger itself.
    const link = join(dir, "ledger-link.jsonl");
    symlinkSync(ledger, link);
    writeFileSync(`${ledger}.lock`, "1");
    const viaLink = [...args3];
    viaLink[viaLink.indexOf(ledger)] = link;
    const linked = spawnSync("node", viaLink, { encoding: "utf8" });
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /holds/);
    rmSync(`${ledger}.lock`);
    // A head that is not the real last line stops the run.
    const wrong = spawnSync("node", [...args3, "--head", "0".repeat(64)], {
      encoding: "utf8",
    });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /does not end where/);
    assert.equal(existsSync(out3), false);
    const right = spawnSync("node", [...args3, "--head", head], {
      encoding: "utf8",
    });
    assert.equal(right.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The command's arguments for a signing run in `dir`, with some of them
 * changed. An undefined value leaves the argument out. */
function commandArgs(
  dir: string,
  changes: Record<string, string | undefined> = {},
): string[] {
  const values: Record<string, string | undefined> = {
    key: join(dir, "private.pem"),
    kid: "k-test",
    kind: "enterprise",
    "customer-id": "acme",
    "customer-name": "Acme Inc",
    "install-id": "install-1",
    seats: "40",
    "not-before": "2027-01-01T00:00:00Z",
    expires: "2028-01-01T00:00:00Z",
    out: join(dir, "acme.license"),
    ledger: join(dir, "ledger.jsonl"),
    ...changes,
  };
  return Object.entries(values).flatMap(([name, value]) =>
    value === undefined ? [] : [`--${name}`, value],
  );
}

function runCommand(args: string[]) {
  const run = spawnSync("node", ["ee/license/sign.ts", ...args], {
    encoding: "utf8",
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

const refusal = (message: string) => ({
  status: 1,
  stdout: "",
  stderr: `${message}\n`,
});

test("each refused argument keeps its error text, and the checks keep their order", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-args-"));
  try {
    writeFileSync(join(dir, "private.pem"), privatePem);
    const out = join(dir, "acme.license");
    const refuses = (args: string[], message: string) =>
      assert.deepEqual(runCommand(args), refusal(message));
    refuses(["kind"], "bad argument near kind");
    refuses(["--kind"], "bad argument near --kind");
    refuses([], "--kind is required");
    refuses(
      commandArgs(dir, { kind: "gold", key: undefined }),
      "--kind is enterprise, trial or staging",
    );
    for (const name of ["key", "out", "ledger"]) {
      refuses(commandArgs(dir, { [name]: undefined }), `--${name} is required`);
    }
    refuses(
      commandArgs(dir, { key: out }),
      "--key, --out and --ledger must be three different files",
    );
    refuses(
      commandArgs(dir, { key: join(dir, "none.pem"), kid: undefined }),
      "cannot read the key file",
    );
    for (const name of [
      "kid",
      "customer-id",
      "customer-name",
      "install-id",
      "seats",
      "not-before",
      "expires",
    ]) {
      refuses(commandArgs(dir, { [name]: undefined }), `--${name} is required`);
    }
    writeFileSync(out, "kept");
    refuses(commandArgs(dir, { kid: undefined }), `${out} already exists`);
    assert.equal(readFileSync(out, "utf8"), "kept");
    assert.equal(existsSync(join(dir, "ledger.jsonl")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that fails under the lock keeps nothing and releases the lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-fail-"));
  try {
    writeFileSync(join(dir, "private.pem"), privatePem);
    const out = join(dir, "acme.license");
    const ledger = join(dir, "ledger.jsonl");
    const fails = (
      changes: Record<string, string | undefined>,
      message: string,
      ledgerText: string,
    ) => {
      writeFileSync(ledger, ledgerText);
      assert.deepEqual(runCommand(commandArgs(dir, changes)), refusal(message));
      assert.equal(readFileSync(ledger, "utf8"), ledgerText);
      assert.equal(existsSync(out), false);
      assert.equal(existsSync(`${ledger}.lock`), false);
    };
    fails({ seats: "-1" }, "seats must be a whole number, 0 or more", "");
    fails({}, "ledger line 1 is not JSON", "x\n");
    // A ledger so full that one more line would pass the limit.
    const start = { n: 1, prev: LEDGER_START, pad: "" };
    start.pad = "x".repeat(
      MAX_LEDGER_BYTES - JSON.stringify(start).length - 10,
    );
    const line = JSON.stringify(start);
    fails(
      { head: createHash("sha256").update(line).digest("hex") },
      "the ledger could not be written, nothing was kept",
      `${line}\n`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
