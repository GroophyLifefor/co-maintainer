/** A finding keeps the exact file path the model gave: files with no
 * extension, dotfiles, and segments holding `[ ] + @` or several dots. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFindings } from "./findings.ts";
import { findingsMarkdownFromJson } from "./findings_json.ts";

const PATHS = [
  "Dockerfile",
  "Makefile",
  "LICENSE",
  ".env",
  ".github/CODEOWNERS",
  "app/[id]/page.tsx",
  "src/routes/+page.svelte",
  "packages/@scope/pkg/index.ts",
  "a.test.ts",
  "src/a.ts",
];

/** The road every finding takes: the model's JSON, rendered to Markdown and
 * parsed again. */
function roundTrip(path: string, lineFrom: number, lineTo: number) {
  const markdown = findingsMarkdownFromJson(
    JSON.stringify({
      findings: [
        {
          severity: "P2",
          blocking: false,
          path,
          lineFrom,
          lineTo,
          title: "The value is never checked",
          body: "An empty value reaches the caller.",
        },
      ],
    }),
  );
  assert.ok(markdown, "the JSON answer renders to Markdown");
  return parseFindings(markdown).map((found) => ({
    path: found.path,
    from: found.from,
    to: found.to,
  }));
}

for (const path of PATHS) {
  test(`a finding on ${path} keeps its path and line`, () => {
    assert.deepEqual(roundTrip(path, 12, 12), [{ path, from: 12, to: 12 }]);
  });

  test(`a finding on ${path} keeps its path and range`, () => {
    assert.deepEqual(roundTrip(path, 12, 14), [{ path, from: 12, to: 14 }]);
  });
}
