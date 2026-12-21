// design/tokens.css is a copy of the design system's tokens. Its first line carries the sha256 of the source file,
// and the rest of the file is that source, byte for byte. This audit hashes the rest and compares it with the first
// line, so an edit made in the copy (and not in the source) fails.
//
//   node scripts/ds/check-tokens.mjs [path/to/tokens.css]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { finish, SITE_DIR } from "./chrome-cdp.mjs";

/** The problems of one copy: an empty list when its first line names the hash of the rest. */
export function tokenProblems(text) {
  const nl = text.indexOf("\n");
  const first = nl < 0 ? text : text.slice(0, nl);
  const declared = /^\/\* source sha256: ([0-9a-f]{64})\b/.exec(first)?.[1];
  if (!declared)
    return ["the first line is not `/* source sha256: <64 hex> ...`"];
  const actual = createHash("sha256")
    .update(nl < 0 ? "" : text.slice(nl + 1))
    .digest("hex");
  return actual === declared
    ? []
    : [
        `the first line says ${declared}, the rest of the file hashes to ${actual}`,
      ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] || `${SITE_DIR}/tokens.css`;
  const problems = tokenProblems(readFileSync(file, "utf8")).map(
    (p) => `${file}: ${p}`,
  );
  // One file is the whole subject of this audit.
  finish("check-tokens", 1, problems);
}
