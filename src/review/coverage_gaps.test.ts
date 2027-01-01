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

test("every kind of gap together gives these lines in this order", () => {
  const paths = Array.from({ length: 12 }, (_, i) => `p${i}.ts`);
  const lines = coverageGapLines([
    { kind: "companion", round: 1, head: "" },
    ...paths.map((path): CoverageGap => ({
      kind: "file",
      path,
      round: 1,
      head: "",
    })),
    {
      kind: "difference",
      since: "bbbbbbbbbb",
      reason: "gone",
      round: 2,
      head: "cccccccccc",
    },
    { kind: "file", path: "x.ts", round: 2, head: "cccccccccc" },
    { kind: "unreadable", count: 1, round: 2, head: "cccccccccc" },
    { kind: "guide", round: 3, head: "h3" },
    { kind: "file", path: "y.ts", round: 3, head: "h3" },
    { kind: "file", path: "z.ts", round: 3, head: "h3" },
    { kind: "unreadable", count: 3, round: 3, head: "h3" },
    {
      kind: "difference",
      since: "s4",
      reason: "refused",
      round: 4,
      head: "h4",
    },
  ]);
  assert.deepEqual(lines, [
    "- Round 1: 12 files were not reviewed: `p0.ts`, `p1.ts`, `p2.ts`, `p3.ts`, `p4.ts`, `p5.ts`, `p6.ts`, `p7.ts`, `p8.ts`, `p9.ts` and 2 more.",
    "- Round 2 (ccccccc): 1 file was not reviewed: `x.ts`.",
    "- Round 3 (h3): 2 files were not reviewed: `y.ts`, `z.ts`.",
    "- Round 1: a companion pull request changed, and the files reviewed before were not read against it.",
    "- Round 2 (ccccccc): the changes since bbbbbbb could not be read, because GitHub no longer has the earlier commit.",
    "- Findings could not be read: Round 2 (ccccccc) with 1 finding, Round 3 (h3) with 3 findings.",
    "- Round 3 (h3): the review guide was rebuilt, and the files reviewed before were not read against the new guide.",
    "- Round 4 (h4): the changes since s4 could not be read, because GitHub refused access to the comparison.",
  ]);
});

test("one later round with one file is counted in the singular", () => {
  const lines = coverageGapLines(
    Array.from({ length: 11 }, (_, i): CoverageGap => {
      return { kind: "file", path: "a.ts", round: i + 1, head: "" };
    }),
  );
  assert.equal(lines[10], "- In 1 later round, 1 more file was not reviewed.");
  assert.deepEqual(coverageGapLines([]), []);
});
