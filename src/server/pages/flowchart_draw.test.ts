import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { flowchartSvg } from "./flowchart.ts";

/** Charts that together take every path of the drawing, each with the whole
 * picture it gave before the drawing was split into steps. */
const expected: { name: string; source: string[]; html: string }[] = JSON.parse(
  readFileSync(
    new URL("./flowchart_draw.expected.json", import.meta.url),
    "utf8",
  ),
);

test("the whole picture of each chart stays the same", () => {
  for (const { name, source, html } of expected) {
    assert.equal(flowchartSvg(source.join("\n")), html, name);
  }
});
