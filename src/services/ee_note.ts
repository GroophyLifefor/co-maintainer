/** Writes the audit entry for changed `ee/` files, once per set of
 * differences, so a daily check does not fill the log. */
import {
  eeNoteText,
  readEeNote,
  type EeManifestSource,
} from "../../ee/license/ee_check.ts";
import type { LicenseState } from "../../ee/license/state.ts";
import { audit } from "./audit.ts";
import { listAudit } from "../store/audit.ts";

const TARGET = "ee-files";

/** Returns true when an entry was written. Never throws. */
export function auditEeNote(
  state: LicenseState | undefined,
  source?: EeManifestSource,
): boolean {
  try {
    const note = readEeNote(state, source);
    if (!note) return false;
    const summary = eeNoteText(note);
    const last = listAudit({ kind: "license" }, 50, 0).items.find(
      (row) => row.target === TARGET,
    );
    if (last?.summary === summary) return false;
    audit("license", summary, { target: TARGET, actor: "system" });
    return true;
  } catch {
    return false;
  }
}
