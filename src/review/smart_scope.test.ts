import assert from "node:assert/strict";
import { test } from "node:test";
import { mostlyNew, onlyText, wholeReasonBefore } from "./smart_scope.ts";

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

const changed = (filename: string, patch?: string, status = "modified") => ({
  filename,
  status,
  patch,
});

test("only prose files and comment lines count as text", () => {
  const text = [
    changed("README.md", "@@ -1 +1 @@\n-a\n+b"),
    changed("src/a.ts", "@@ -1,2 +1,2 @@\n const x = 1;\n-// teh\n+// the\n+"),
    changed("src/a.ts", "@@ -1 +1 @@\n- * Retrys.\n+ * Retries."),
    changed("src/a.go", "@@ -1 +1 @@\n-/* teh */\n+/* the */"),
    changed("a.py", "@@ -1 +1 @@\n-# teh\n+# the"),
  ];
  for (const file of text) assert.equal(onlyText([file]), true, file.patch);
  assert.equal(onlyText(text), true);
});

test("anything that can change what runs is not text", () => {
  const code = [
    changed("src/a.ts", "@@ -1 +1 @@\n-a < b\n+a <= b"),
    // A block comment opened or closed switches code off or on.
    changed("src/a.ts", "@@ -1 +1,2 @@\n+/*\n run();"),
    changed("src/a.ts", "@@ -1 +1,2 @@\n+*/\n run();"),
    changed("src/a.ts", "@@ -1 +1 @@\n+/* why */ run();"),
    changed("src/a.ts", "@@ -1 +1 @@\n+// @ts-ignore"),
    changed("src/a.go", "@@ -1 +1 @@\n+//go:build linux"),
    changed("a.sh", "@@ -1 +1 @@\n+#!/bin/bash"),
    changed("requirements.txt", "@@ -1 +1 @@\n+# pinned\n+left-pad==1"),
    changed("config.json", "@@ -1 +1 @@\n+// note"),
    changed("logo.png"),
    changed("src/a.ts", "", "renamed"),
    { filename: "a.md", previous_filename: "a.ts", status: "renamed" },
  ];
  for (const file of code) {
    assert.equal(onlyText([file]), false, JSON.stringify(file));
  }
});
