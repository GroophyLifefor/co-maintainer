/** "No actionable findings" counts as an empty review only when the findings
 * section holds no finding. Inside a finding it is just text. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFindings } from "./findings.ts";
import { findingsMarkdownFromJson } from "./findings_json.ts";

const TWO_FINDINGS = `## Findings

### [P1 · blocking] \`src/a.ts\`: \`divide()\`
Location: \`src/a.ts:10\`

divide returns Infinity when b is 0.

### [P2 · non-blocking] \`src/b.ts\`: \`average()\`
Location: \`src/b.ts:20-22\`

No actionable findings in the tests, but average throws on an empty array.
`;

test("a finding body that says the phrase keeps every finding", () => {
  assert.deepEqual(
    parseFindings(TWO_FINDINGS).map((finding) => [finding.path, finding.from]),
    [
      ["src/a.ts", 10],
      ["src/b.ts", 20],
    ],
  );
});

test("the phrase on its own line inside a finding body keeps the finding", () => {
  const found = parseFindings(`## Findings

### [P1 · blocking] \`src/a.ts\`
Location: \`src/a.ts:10\`

The empty answer is printed as:

No actionable findings.
`);
  assert.equal(found.length, 1);
});

test("a section whose only content is the phrase has no findings", () => {
  assert.deepEqual(
    parseFindings("## Findings\n\nNo actionable findings.\n"),
    [],
  );
});

test("the phrase in bold on its own line has no findings", () => {
  assert.deepEqual(
    parseFindings("## Findings\n\n**No actionable findings.**\n"),
    [],
  );
});

test("a JSON finding with the phrase in its title or body is kept", () => {
  for (const [title, body] of [
    ["No actionable findings are reported for an empty diff", "It is wrong."],
    ["divide does not guard zero", "No actionable findings in the tests."],
  ]) {
    const markdown = findingsMarkdownFromJson(
      JSON.stringify({
        findings: [
          {
            severity: "P1",
            blocking: true,
            path: "src/a.ts",
            lineFrom: 10,
            title,
            body,
          },
        ],
      }),
    );
    assert.ok(markdown);
    assert.equal(parseFindings(markdown).length, 1, title);
  }
});

test("the phrase inside a sentence does not empty a section without headings", () => {
  const found = parseFindings(`## Findings

There are no actionable findings in the tests, but src/a.ts:10 divides by zero.
`);
  assert.equal(found.length, 1);
});
