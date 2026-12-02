/** What a new license file takes away from the one in use.
 *
 * Loading a file that gives less than the current one (fewer modules, fewer
 * seats, an earlier end, another installation, a staging file over a real one)
 * must be a choice somebody made on purpose, so the load asks first. Pure. */
import { parseUtc, type LicensePayload } from "./format.ts";

export type Reduction =
  | { kind: "modules"; removed: string[] }
  | { kind: "seats"; from: number; to: number }
  | { kind: "ends_earlier"; from: string; to: string }
  | { kind: "other_installation" }
  | { kind: "dry_run" };

/** `previous` is the file in use, when it reads. `installId` is this
 * installation. */
export function rightsReduction(
  previous: LicensePayload | undefined,
  next: LicensePayload,
  installId: string,
): Reduction[] {
  const found: Reduction[] = [];
  if (previous) {
    const removed = previous.modules.filter((m) => !next.modules.includes(m));
    if (removed.length > 0) found.push({ kind: "modules", removed });
    if (next.seats < previous.seats) {
      found.push({ kind: "seats", from: previous.seats, to: next.seats });
    }
    const was = parseUtc(previous.expires_at);
    const will = parseUtc(next.expires_at);
    if (was !== undefined && will !== undefined && will < was) {
      found.push({
        kind: "ends_earlier",
        from: previous.expires_at,
        to: next.expires_at,
      });
    }
    if (next.kind === "staging" && previous.kind !== "staging") {
      found.push({ kind: "dry_run" });
    }
  }
  if (
    next.install_id !== installId &&
    (previous === undefined || previous.install_id === installId)
  ) {
    found.push({ kind: "other_installation" });
  }
  return found;
}

/** One plain sentence for each, shown on the page and by the command. */
export function describeReduction(item: Reduction): string {
  switch (item.kind) {
    case "modules":
      return `Turns off ${item.removed.join(", ")}.`;
    case "seats":
      return `Lowers the seats from ${item.from} to ${item.to}.`;
    case "ends_earlier":
      return `Ends earlier, on ${item.to.slice(0, 10)} instead of ${item.from.slice(0, 10)}.`;
    case "other_installation":
      return "Is for another installation than this one.";
    case "dry_run":
      return "Is a staging license: reviews are made but nothing is written to GitHub.";
  }
}
