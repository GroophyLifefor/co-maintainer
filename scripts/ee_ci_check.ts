/** PR-time check of the signed `dist/ee` manifest, run by the `ee-manifest`
 * CI job after a build made with the `CM_MANIFEST_KEY` secret.
 *
 *   node scripts/ee_ci_check.ts [dist/ee]
 *
 * It uses the shipped public keys (no injected ones), so it fails when the
 * key in `ee/license/keys.ts` is not the pair of the secret. Four checks:
 *   1. dist/ee has a manifest and it verifies against the shipped keys
 *   2. untouched files with a license give no note
 *   3. one changed file with a license gives the note naming that file
 *   4. the same changed file with no license gives nothing
 * It changes only a temp copy and prints one line per check. */
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  MANIFEST_FILE,
  readEeNote,
  readEeTree,
} from "../ee/license/ee_check.ts";
import { MANIFEST_KEYS } from "../ee/license/keys.ts";
import { verifyManifest } from "../ee/license/manifest.ts";
import type { LicenseState } from "../ee/license/state.ts";

const state = (status: LicenseState["status"]): LicenseState => ({
  status,
  modules: [],
  dryRun: false,
  effectiveAt: 0,
  notes: [],
});

let failed = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

const root = resolve(process.argv[2] ?? "dist/ee");
let text = "";
try {
  text = readFileSync(join(root, MANIFEST_FILE), "utf8");
} catch {
  check("manifest-verifies", false, `${join(root, MANIFEST_FILE)} not found`);
}
if (text === "" && failed === 0) {
  check("manifest-verifies", false, `${join(root, MANIFEST_FILE)} is empty`);
}
const verified = text ? verifyManifest(text, MANIFEST_KEYS) : undefined;
if (verified) {
  check(
    "manifest-verifies",
    verified.ok,
    verified.ok
      ? `kid ${verified.manifest.kid}, ${Object.keys(verified.manifest.files).length} files`
      : `reason ${verified.reason}`,
  );
}

if (verified?.ok) {
  const active = state("active");
  const untouched = readEeNote(active, { root });
  check(
    "untouched-no-note",
    untouched === undefined,
    untouched === undefined ? "no note" : JSON.stringify(untouched),
  );

  const copy = mkdtempSync(join(tmpdir(), "ee-ci-"));
  try {
    cpSync(root, copy, { recursive: true });
    const target = Object.keys(readEeTree(copy)).sort()[0]!;
    writeFileSync(
      join(copy, target),
      `${readFileSync(join(copy, target), "utf8")}\n// changed in CI\n`,
    );
    const licensed = readEeNote(active, { root: copy });
    check(
      "changed-with-license-note",
      licensed !== undefined && licensed.changed.includes(target),
      licensed === undefined
        ? "no note"
        : `changed ${licensed.changed.join(" ")}`,
    );
    const free = readEeNote(state("none"), { root: copy });
    check(
      "changed-without-license-nothing",
      free === undefined,
      free === undefined ? "no note" : JSON.stringify(free),
    );
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

console.log(
  failed === 0
    ? "ee manifest check: ok"
    : `ee manifest check: ${failed} failed`,
);
process.exit(failed === 0 ? 0 : 1);
