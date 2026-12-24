/** Which lines of the Metadata block a posted pull request review shows.
 *
 * Only the posted text changes. What a review records, and what the Activity
 * page shows, stays the same whatever this says.
 */

/** The names a choice is made of, one for each line the block can carry.
 * `extensions` covers every line extensions add. */
export const METADATA_LINES = [
  "activity",
  "version",
  "model",
  "duration",
  "coverage",
  "excluded",
  "tools",
  "companions",
  "extensions",
] as const;

export type MetadataLine = (typeof METADATA_LINES)[number];

export const METADATA_SETTING_HELP = `all, none, or a comma separated list of: ${METADATA_LINES.join(", ")}`;

function names(value: string): string[] {
  return value
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
}

/** Why `set` and the dashboard refuse a value, or undefined when it is
 * fine. */
export function reviewMetadataProblem(value: string): string | undefined {
  const given = names(value);
  if (given.length === 1 && (given[0] === "all" || given[0] === "none")) {
    return undefined;
  }
  const known: readonly string[] = METADATA_LINES;
  return given.length > 0 && given.every((name) => known.includes(name))
    ? undefined
    : `must be ${METADATA_SETTING_HELP}`;
}

/** Reads a config or environment value. Unset or blank shows every line. A
 * name that is not a line shows nothing, so a mistyped value never posts a
 * line someone meant to keep private. `all` and `none` count only alone:
 * mixed with names they show nothing. */
export function metadataLinesFrom(value: unknown): Set<MetadataLine> {
  const given = typeof value === "string" ? names(value) : [];
  if (given.length === 0 || (given.length === 1 && given[0] === "all")) {
    return new Set(METADATA_LINES);
  }
  if (given.includes("all") || given.includes("none")) return new Set();
  return new Set(METADATA_LINES.filter((line) => given.includes(line)));
}

/** A comment GitHub does not draw, for a review whose block no longer names
 * its job or version. The App finds its own posted review by it, after a
 * crash or a restored database. It carries the job id and nothing else. */
export function reviewMarker(jobId: string): string {
  return `<!-- co-maintainer review ${jobId} -->`;
}

const MARKER = /<!-- co-maintainer review [\w-]+ -->/;

/** The posted body with the marker, when the chosen lines need one. */
export function withReviewMarker(
  body: string,
  jobId: string,
  shown: ReadonlySet<MetadataLine>,
): string {
  return shown.has("activity") && shown.has("version")
    ? body
    : `${body}\n\n${reviewMarker(jobId)}`;
}

/** Whether a posted review body is one co-maintainer wrote. */
export function isOwnReviewBody(body: string): boolean {
  return (
    MARKER.test(body) ||
    (body.includes("- Activity: ") &&
      body.includes("- co-maintainer version: "))
  );
}

/** Whether a posted review body is the one this job wrote. */
export function isReviewOfJob(body: string, jobId: string): boolean {
  return (
    body.includes(`- Activity: ${jobId}`) || body.includes(reviewMarker(jobId))
  );
}
