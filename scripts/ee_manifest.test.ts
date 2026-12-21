import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { verifyManifest, checkEeFiles } from "../ee/license/manifest.ts";
import { buildManifestText } from "./ee_manifest.ts";

test("a manifest the script writes verifies and matches its files", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const files = { "license/a.js": "one\n", "sso/b.js": Buffer.from("two\n") };
  const text = buildManifestText(
    files,
    String(privateKey.export({ type: "pkcs8", format: "pem" })),
    "build-1",
  );
  const result = verifyManifest(text, {
    "build-1": String(publicKey.export({ type: "spki", format: "pem" })),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(checkEeFiles(result.manifest, files).clean, true);
  assert.equal(
    checkEeFiles(result.manifest, { ...files, "license/a.js": "x" }).clean,
    false,
  );
});
