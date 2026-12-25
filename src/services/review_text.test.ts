import assert from "node:assert/strict";
import { test } from "node:test";
import { severityOf } from "./review_text.ts";

test("the severity is read from the heading, P2 when it names none", () => {
  assert.equal(severityOf("P0 · blocking: token is logged"), "P0");
  assert.equal(severityOf("Naming (P3)"), "P3");
  assert.equal(severityOf("Token is logged"), "P2");
  assert.equal(severityOf("P10 is not a level"), "P2");
});
