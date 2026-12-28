import assert from "node:assert/strict";
import { test } from "node:test";
import { inlineCommentBody, severityOf } from "./review_text.ts";

test("the severity is read from the heading, P2 when it names none", () => {
  assert.equal(severityOf("P0 · blocking: token is logged"), "P0");
  assert.equal(severityOf("Naming (P3)"), "P3");
  assert.equal(severityOf("Token is logged"), "P2");
  assert.equal(severityOf("P10 is not a level"), "P2");
});

for (const suggestion of [false, true]) {
  test(`a secret in an inline comment's code excerpt is masked (suggestion: ${suggestion})`, () => {
    // Built here so that no secret-shaped string is committed.
    const token = `ghp_${"a1".repeat(18)}`;
    const body = inlineCommentBody(
      {
        path: "src/app.ts",
        from: 4,
        to: 4,
        heading: "P0 · blocking: a token is committed",
        excerpt: `The token is in the code:\n\n\`\`\`ts\nconst key = "${token}";\n\`\`\``,
      },
      suggestion,
    );
    assert.ok(!body.includes(token), body);
    // punctuation: code, the masked line is TypeScript and keeps its semicolon
    assert.ok(body.includes('const key = "[redacted]";'), body);
  });
}
