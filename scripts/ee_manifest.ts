/** Writes `ee.manifest` for a built `ee/` folder, signed with the build key.
 *
 *   node scripts/ee_manifest.ts <ee dir> <private key pem> <key id>
 *   node scripts/ee_manifest.ts          (the build: dist/ee, key from env)
 *
 * `npm run build` runs the second form after `tsc`. It reads the key file
 * path from CM_MANIFEST_KEY_FILE and the key id from CM_MANIFEST_KID. With no
 * key file set it says so and writes nothing, so a build without the release
 * key still works and ships no manifest (the note then stays off). The
 * private key is the build's own and never the license key. It prints the
 * file names and counts, nothing from the key. */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEeTree, MANIFEST_FILE } from "../ee/license/ee_check.ts";
import { MANIFEST_PREFIX, MANIFEST_VERSION } from "../ee/license/manifest.ts";

export function buildManifestText(
  files: Record<string, string | Buffer>,
  privateKeyPem: string,
  kid: string,
): string {
  const hashes: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) {
    hashes[path] = createHash("sha256").update(files[path]!).digest("hex");
  }
  const bytes = Buffer.from(
    JSON.stringify({ v: MANIFEST_VERSION, kid, files: hashes }),
    "utf8",
  );
  const signature = sign(
    null,
    Buffer.concat([Buffer.from(MANIFEST_PREFIX, "utf8"), bytes]),
    createPrivateKey(privateKeyPem),
  );
  return `${bytes.toString("base64url")}.${signature.toString("base64url")}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const fromBuild = args.length === 0;
  const dir = fromBuild ? "dist/ee" : args[0];
  const keyPath = fromBuild ? process.env.CM_MANIFEST_KEY_FILE : args[1];
  const kid = fromBuild ? process.env.CM_MANIFEST_KID : args[2];
  if (fromBuild && !keyPath) {
    console.log(`${MANIFEST_FILE}: no build key set, none written`);
    process.exit(0);
  }
  if (!dir || !keyPath || !kid) {
    console.error(
      "usage: node scripts/ee_manifest.ts <ee dir> <private key pem> <key id>",
    );
    process.exit(2);
  }
  const files = readEeTree(dir);
  writeFileSync(
    join(dir, MANIFEST_FILE),
    buildManifestText(files, readFileSync(keyPath, "utf8"), kid),
  );
  console.log(
    `${MANIFEST_FILE}: ${Object.keys(files).length} files, key ${kid}`,
  );
}
