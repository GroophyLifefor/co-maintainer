/** Keyboard hints use the design system's code font. A `font` shorthand that
 * ends in `inherit` is invalid CSS (a shorthand needs a real family), the
 * browser drops the whole line and `kbd` falls back to its own default. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { styles } from "./styles.ts";

test("kbd takes the token code font and no invalid font shorthand", () => {
  const rules = [...styles.matchAll(/(?:^|[}\n])kbd \{([^}]*)\}/g)].map(
    (match) => match[1]!,
  );
  assert.ok(rules.length > 0, "the kbd rule is missing");
  assert.ok(
    rules.some((body) => /font-family:\s*var\(--font-code\)/.test(body)),
    "kbd does not use the token code font",
  );
  for (const body of rules) {
    assert.doesNotMatch(body, /\bfont:\s*[^;]*\binherit\b/);
  }
});
