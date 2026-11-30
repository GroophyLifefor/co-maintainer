import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyLicenseFile } from "./format.ts";
import {
  appendLedger,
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
  for (let i = 0; i < 3; i += 1) {
    const { text, payload } = signLicense(privatePem, {
      ...input,
      id: `lic-${i}`,
    });
    ledger += `${appendLedger(ledger, payload, text).line}\n`;
  }
  assert.equal(readLedger(ledger).length, 3);
  const again = signLicense(privatePem, { ...input, id: "lic-1" });
  assert.throws(
    () => appendLedger(ledger, again.payload, again.text),
    /already in the ledger/,
  );
  const edited = ledger.replace('"seats":40', '"seats":400');
  assert.throws(() => readLedger(edited), /chain breaks at line 2/);
  const removed = ledger
    .split("\n")
    .filter((_, i) => i !== 1)
    .join("\n");
  assert.throws(() => readLedger(removed), /chain breaks at line 2/);
});

test("the command writes the file and one ledger line, and never prints the key", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-"));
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
  assert.equal(stdout.includes("PRIVATE"), false);
  const file = readFileSync(out, "utf8");
  assert.equal(verifyLicenseFile(file, { "k-test": publicPem }).ok, true);
  assert.equal(readLedger(readFileSync(ledger, "utf8")).length, 1);
  // Running it again must not overwrite the file or touch the ledger.
  const second = spawnSync("node", args, { encoding: "utf8" });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists/);
  assert.equal(readLedger(readFileSync(ledger, "utf8")).length, 1);
});
