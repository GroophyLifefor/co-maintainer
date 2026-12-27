import assert from "node:assert/strict";
import { test } from "node:test";
import {
  coverageGapLines,
  nextCoverageGaps,
  type CoverageGap,
} from "./coverage_gaps.ts";

test("one reason from one round is one line with its round", () => {
  const lines = coverageGapLines([
    { kind: "unreadable", count: 2, round: 1, head: "aaaaaaaaaa" },
  ]);
  assert.deepEqual(lines, [
    "- Round 1 (aaaaaaa): 2 findings could not be read.",
  ]);
});

test("the same reason from many rounds stays one line that names them", () => {
  const gaps: CoverageGap[] = [];
  for (let round = 2; round <= 40; round++) {
    gaps.push({ kind: "guide", round, head: `h${round}` });
    gaps.push({ kind: "companion", round, head: `h${round}` });
    gaps.push({ kind: "unreadable", count: 1, round, head: `h${round}` });
    gaps.push({
      kind: "difference",
      since: `s${round}`,
      reason: "cap",
      round,
      head: `h${round}`,
    });
  }
  const lines = coverageGapLines(gaps);
  assert.equal(lines.length, 4, lines.join("\n"));
  const guide = lines.find((line) => line.includes("review guide"));
  assert.ok(guide?.includes("Round 2 (h2)"), guide);
  assert.ok(guide?.includes("Round 11 (h11)"), guide);
  assert.ok(!guide?.includes("Round 12 "), guide);
  assert.ok(guide?.includes("and 29 later rounds"), guide);
  assert.ok(lines.every((line) => line.length < 1000));
});

test("different reasons for an unreadable difference stay apart", () => {
  const lines = coverageGapLines([
    { kind: "difference", since: "s1", reason: "gone", round: 2, head: "h2" },
    { kind: "difference", since: "s2", reason: "cap", round: 3, head: "h3" },
  ]);
  assert.equal(lines.length, 2, lines.join("\n"));
});

test("unread files from many rounds are listed for the first rounds and counted after", () => {
  const gaps: CoverageGap[] = [];
  for (let round = 1; round <= 30; round++) {
    gaps.push({ kind: "file", path: `f${round}.ts`, round, head: `h${round}` });
  }
  const lines = coverageGapLines(gaps);
  assert.equal(lines.length, 11, lines.join("\n"));
  assert.ok(lines[9].startsWith("- Round 10 (h10)"), lines[9]);
  assert.equal(
    lines[10],
    "- In 20 later rounds, 20 more files were not reviewed.",
  );
});

test("a round without a file list keeps the files earlier rounds left unread", () => {
  const previous: CoverageGap[] = [
    { kind: "file", path: "a.ts", round: 1, head: "h1" },
  ];
  const next = nextCoverageGaps(previous, {
    scope: "incremental",
    round: 2,
    head: "h2",
    read: [],
    unread: [],
    unreadableFindings: 0,
    guideRebuilt: false,
    companionChanged: false,
    difference: { since: "h1", reason: "gone" },
  });
  assert.deepEqual(
    next.map((gap) => gap.kind),
    ["file", "difference"],
  );
});
