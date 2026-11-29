/** Keyboard hints use the page font. `font: 500 10px/1.6 inherit` is invalid
 * CSS (a shorthand needs a real family), so the browser dropped the whole
 * line and `kbd` fell back to its monospace default. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { styles } from "./styles.ts";

test("kbd keeps the page font: no font shorthand that ends in inherit", () => {
  const rule = /\.app kbd,\s*\.pal kbd \{([^}]*)\}/.exec(styles);
  assert.ok(rule, "the kbd rule is missing");
  const body = rule[1]!;
  assert.match(body, /font-family:\s*inherit/);
  assert.match(body, /font-variant-numeric:\s*tabular-nums/);
  assert.doesNotMatch(body, /\bfont:\s*[^;]*\binherit\b/);
});
