import assert from "node:assert/strict";
import { test } from "node:test";
import { mostlyNew, wholeReasonBefore } from "./smart_scope.ts";

const quiet = {
  sinceCommit: "abc1234",
  guideRebuilt: false,
  companionChanged: false,
  gaps: [],
  blocked: false,
};

test("a whole read is due for each reason known before the comparison", () => {
  assert.equal(wholeReasonBefore(quiet), undefined);
  assert.equal(
    wholeReasonBefore({ ...quiet, sinceCommit: undefined }),
    "first",
  );
  assert.equal(wholeReasonBefore({ ...quiet, blocked: true }), "blocked");
  assert.equal(wholeReasonBefore({ ...quiet, guideRebuilt: true }), "guide");
  assert.equal(
    wholeReasonBefore({ ...quiet, companionChanged: true }),
    "companion",
  );
  assert.equal(
    wholeReasonBefore({
      ...quiet,
      gaps: [{ kind: "unreadable", count: 1, round: 1, head: "a" }],
    }),
    "unread",
  );
});

test("a file the model never got waits for the next round, not a whole read", () => {
  assert.equal(
    wholeReasonBefore({
      ...quiet,
      gaps: [{ kind: "file", path: "a.ts", round: 1, head: "a" }],
    }),
    undefined,
  );
});

test("mostly new counts the pull request's own changed lines only", () => {
  const pull = [
    { filename: "a", changes: 6 },
    { filename: "b", changes: 4 },
  ];
  assert.equal(mostlyNew([{ filename: "a", changes: 5 }], pull), true);
  assert.equal(mostlyNew([{ filename: "b", changes: 4 }], pull), false);
  // A file a merge of the base branch brought is not the pull request's.
  assert.equal(mostlyNew([{ filename: "base", changes: 900 }], pull), false);
  assert.equal(mostlyNew([], []), false);
});
