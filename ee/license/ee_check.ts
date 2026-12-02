/** Reads `ee/` from disk and runs the manifest check on it.
 *
 * The release carries `ee.manifest` next to the files it lists. With no
 * manifest (running from source), or one that does not verify, there is
 * nothing to compare against, so there is no note: a note there would be a
 * claim with no proof. With no license there is no note either. Nothing here
 * stops a review. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_KEYS } from "./keys.ts";
import {
  checkEeFiles,
  eeNote,
  verifyManifest,
  type EeNote,
  type ManifestKeys,
} from "./manifest.ts";
import type { LicenseState } from "./state.ts";

export const MANIFEST_FILE = "ee.manifest";

/** Not part of what is compared: the manifest itself, tests, and the
 * simulate helpers that are never shipped. */
function skipped(path: string): boolean {
  return (
    path === MANIFEST_FILE ||
    path.startsWith("simulate/") ||
    /\.test\.[cm]?[jt]s$/.test(path)
  );
}

/** Every file under `root` as path (with `/`) to content. */
export function readEeTree(
  root: string,
  dir = root,
  out: Record<string, Buffer> = {},
): Record<string, Buffer> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      readEeTree(root, full, out);
      continue;
    }
    const path = relative(root, full).split("\\").join("/");
    if (!skipped(path)) out[path] = readFileSync(full);
  }
  return out;
}

/** The `ee/` folder this code runs from. */
export function defaultEeRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/** True for the states where a license file is in effect. A file that does
 * not read and no file at all are not licensed. */
export function isLicensed(state: LicenseState | undefined): boolean {
  return (
    state !== undefined && state.status !== "none" && state.status !== "invalid"
  );
}

/** Where to read the files and which keys to trust. Tests set it. */
export type EeManifestSource = { root?: string; keys?: ManifestKeys };

/** The note for this disk and this license state, or nothing. Never throws. */
export function readEeNote(
  state: LicenseState | undefined,
  options: EeManifestSource = {},
): EeNote | undefined {
  if (!isLicensed(state)) return undefined;
  try {
    const root = options.root ?? defaultEeRoot();
    let text: string;
    try {
      text = readFileSync(join(root, MANIFEST_FILE), "utf8");
    } catch {
      return undefined;
    }
    const result = verifyManifest(text, options.keys ?? MANIFEST_KEYS);
    if (!result.ok) return undefined;
    return eeNote(checkEeFiles(result.manifest, readEeTree(root)), true);
  } catch {
    return undefined;
  }
}

/** One line for the page and the audit log. */
export function eeNoteText(note: EeNote): string {
  const parts: string[] = [];
  if (note.changed.length) parts.push(`changed ${note.changed.join(" ")}`);
  if (note.missing.length) parts.push(`missing ${note.missing.join(" ")}`);
  if (note.added.length) parts.push(`added ${note.added.join(" ")}`);
  return `Files under ee/ differ from the release (${parts.join(", ")}). The license does not allow changing them. Reviews are not affected.`;
}

/** A stable text for the same set of differences, to write the audit entry
 * once and not on every check. */
export function eeNoteKey(note: EeNote): string {
  return JSON.stringify([note.changed, note.missing, note.added]);
}
