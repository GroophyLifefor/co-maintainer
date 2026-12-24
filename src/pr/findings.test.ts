import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFindings } from "./findings.ts";

test("free text keeps ordinary words apart from file locations", () => {
  const found = parseFindings(
    "Uses node:24 on localhost:3000, see [src/a.ts:10] and bin/run:4 and Makefile:2.",
  );
  assert.deepEqual(
    found.map((finding) => `${finding.path}:${finding.from}`),
    ["src/a.ts:10", "bin/run:4", "Makefile:2"],
  );
});
