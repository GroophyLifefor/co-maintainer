/** The newer baseline of `downgrade_check.ts`: the newest release below the
 * version being built. */

/** `x.y.z` only, so a prerelease or a malformed entry never counts. */
function parseRelease(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match?.slice(1).map(Number);
}

function compare(a: number[], b: number[]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** `listing` is the output of `npm view <name> versions --json`, which is a
 * bare string rather than an array for a package with one version. Throws with
 * the reason instead of returning nothing, so a run cannot skip quietly. */
export function newestEarlierRelease(listing: string, current: string): string {
  const limit = parseRelease(current.split(/[-+]/)[0]);
  if (!limit) {
    throw new Error(`package.json version "${current}" is not x.y.z`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(listing);
  } catch {
    throw new Error(`npm view did not print JSON: ${listing.slice(0, 200)}`);
  }
  let best: { version: string; parts: number[] } | undefined;
  for (const version of [parsed].flat()) {
    if (typeof version !== "string") continue;
    const parts = parseRelease(version);
    if (!parts || compare(parts, limit) >= 0) continue;
    if (!best || compare(parts, best.parts) > 0) best = { version, parts };
  }
  if (!best) {
    throw new Error(`npm lists no release lower than ${current}`);
  }
  return best.version;
}
