import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { test } from "node:test";
import { MANIFEST_KEYS } from "./keys.ts";

// The shipped build has no injected keys, so this runs on the defaults.
test("the shipped manifest keys hold a real Ed25519 public key", () => {
  const ids = Object.keys(MANIFEST_KEYS);
  assert.ok(ids.length > 0, "MANIFEST_KEYS is empty, no manifest can verify");
  for (const id of ids) {
    const key = createPublicKey(MANIFEST_KEYS[id]!);
    assert.equal(key.asymmetricKeyType, "ed25519", id);
  }
});
