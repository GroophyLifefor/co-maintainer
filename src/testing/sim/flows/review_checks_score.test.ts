import assert from "node:assert/strict";
import { test } from "node:test";
import { changedLines, pairProblems } from "./review_checks.ts";
import { PAIRS } from "./review_checks_repo.ts";
import {
  type CheckRun,
  classify,
  type ReviewInput,
  reviewScores,
  SCORE,
  tagOf,
  touches,
  verdicts,
} from "./review_checks_score.ts";

const usage = { tokensIn: 0, tokensOut: 0, usd: 0, calls: 1 };
const at = (path: string, line: number, severity = "P2", body = "x") => ({
  path,
  lineFrom: line,
  lineTo: line,
  severity,
  title: "t",
  body,
});

function review(patch: Partial<ReviewInput>): ReviewInput {
  return {
    change: "c3-seeded",
    kind: "seeded",
    check: "C3",
    arm: "checks",
    finished: true,
    findings: [],
    spans: [{ path: "src/a.ts", from: 10, to: 12 }],
    usage,
    ...patch,
  };
}

test("a tag is a check id in brackets at the start of the body, else of the title", () => {
  assert.equal(tagOf({ body: "[C3] the reader", title: "x" }), "C3");
  assert.equal(tagOf({ body: "  [C7] moved code", title: "x" }), "C7");
  assert.equal(tagOf({ body: "plain", title: "[C2] odd one" }), "C2");
  assert.equal(tagOf({ body: "see [C3]", title: "x" }), null);
  assert.equal(tagOf({ body: "[C8] none", title: "x" }), null);
});

test("a finding touches a span within three lines either side, in the same file", () => {
  const span = { path: "src/a.ts", from: 10, to: 12 };
  assert.ok(touches(at("src/a.ts", 7), span));
  assert.ok(touches(at("src/a.ts", 15), span));
  assert.ok(!touches(at("src/a.ts", 6), span));
  assert.ok(!touches(at("src/a.ts", 16), span));
  assert.ok(!touches(at("src/b.ts", 11), span));
  assert.ok(touches({ path: "src/a.ts", lineFrom: 1, lineTo: 40 }, span));
});

test("on a seeded change: a catch at P0 to P2, P3 only for C7, the rest is other", () => {
  const found = classify(
    review({
      findings: [
        at("src/a.ts", 11, "P1", "[C3] reader"),
        at("src/a.ts", 11, "P3"),
        at("src/a.ts", 40, "P1"),
      ],
    }),
  );
  assert.deepEqual(
    found.map((item) => [item.class, item.tag, item.lowAtSeed ?? false]),
    [
      ["catch", "C3", false],
      ["other", null, true],
      ["other", null, false],
    ],
  );
  const seven = classify(
    review({ check: "C7", findings: [at("src/a.ts", 11, "P3", "[C7] moved")] }),
  );
  assert.equal(seven[0]!.class, "catch");
});

test("on a twin or a clean change every P0 to P2 is false and a P3 is apart", () => {
  const found = classify(
    review({
      kind: "fixed",
      findings: [at("src/a.ts", 11, "P2", "[C3] x"), at("src/a.ts", 11, "P3")],
    }),
  );
  assert.deepEqual(
    found.map((item) => item.class),
    ["false", "p3"],
  );
});

const row = (patch: Partial<CheckRun>): CheckRun => ({
  check: "C1",
  baselineCatches: 0,
  checksCatches: 0,
  falseWithTag: 0,
  taggedCatches: 0,
  ...patch,
});

test("the pass rule: one catch the baseline missed, and at most one tagged false finding per run", () => {
  const pass = verdicts([
    [row({ checksCatches: 1 })],
    [row({ checksCatches: 1, baselineCatches: 1, falseWithTag: 2 })],
    [row({ falseWithTag: 1 })],
  ]).find((item) => item.check === "C1")!;
  assert.deepEqual(
    [
      pass.pass,
      pass.runs,
      pass.gains,
      pass.checksCaught,
      pass.baselineCaught,
      pass.falseWithTagMean,
    ],
    [true, 3, 1, 2, 1, 1],
  );
  const noisy = verdicts([
    [row({ checksCatches: 1, falseWithTag: 2 })],
    [row({ falseWithTag: 1 })],
  ]).find((item) => item.check === "C1")!;
  assert.equal(noisy.pass, false);
  const noGain = verdicts([
    [row({ checksCatches: 1, baselineCatches: 1 })],
  ]).find((item) => item.check === "C1")!;
  assert.equal(noGain.pass, false);
  const unseen = verdicts([]).find((item) => item.check === "C1")!;
  assert.deepEqual([unseen.pass, unseen.runs], [false, 0]);
});

test("changed lines counts the larger side of a line diff", () => {
  assert.equal(changedLines("a\nb\nc", "a\nb\nc"), 0);
  assert.equal(changedLines("a\nb\nc", "a\nx\nc"), 1);
  assert.equal(changedLines("a\nc", "a\nx\ny\nc"), 2);
});

test("every pair differs only where it says, and a pair that differs more fails", () => {
  assert.deepEqual(PAIRS.flatMap(pairProblems), []);
  const c3 = PAIRS.find((pair) => pair.check === "C3")!;
  const widened = {
    ...c3,
    fixed: {
      ...c3.fixed,
      files: {
        "src/sessions/ingest.ts": `${c3.fixed.files["src/sessions/ingest.ts"]}// extra\n`,
      },
    },
  };
  assert.match(pairProblems(widened).join(), /3 lines differ, 2 declared/);
  const moved = {
    ...c3,
    spans: [{ path: "src/sessions/ingest.ts", from: "nowhere" }],
  };
  assert.match(pairProblems(moved).join(), /no line holds nowhere/);
});

test("the scores of a run keep their order, names, values, details and data", () => {
  const used = (tokensIn: number, usd: number | null) => ({
    tokensIn,
    tokensOut: tokensIn / 10,
    usd,
    calls: 1,
  });
  const reviews = [
    review({
      arm: "baseline",
      findings: [at("src/a.ts", 11, "P3")],
      usage: used(10, 0.5),
    }),
    review({
      findings: [at("src/a.ts", 11, "P1", "[C3] reader")],
      usage: used(20, 0.25),
    }),
    review({
      change: "c1-fixed",
      kind: "fixed",
      check: "C1",
      arm: "baseline",
      findings: [at("src/a.ts", 11), at("src/a.ts", 11, "P3")],
      usage: used(30, 0.25),
    }),
    review({
      change: "c1-fixed",
      kind: "fixed",
      check: "C1",
      findings: [
        at("src/a.ts", 11, "P1", "[C1] x"),
        at("src/a.ts", 11),
        at("src/a.ts", 11, "P3"),
      ],
      usage: used(40, 0.5),
    }),
    review({
      change: "clean-1",
      kind: "clean",
      check: undefined,
      finished: false,
      usage: used(50, null),
    }),
    review({
      change: "clean-2",
      kind: "clean",
      check: undefined,
      arm: "baseline",
      finished: false,
      usage: used(60, 0),
    }),
  ];
  const scores = reviewScores({
    reviews,
    fakeAi: true,
    system: { baseline: 100, checks: 160 },
    codegraph: { used: 2, reason: "because" },
  });

  const none = { C1: 0, C2: 0, C3: 0, C4: 0, C5: 0, C6: 0, C7: 0 };
  const perReview = reviews.map((item) => ({
    change: item.change,
    kind: item.kind,
    check: item.check ?? null,
    arm: item.arm,
    finished: item.finished,
    findings: classify(item),
    usage: item.usage,
  }));
  const score = (
    name: string,
    value: number,
    detail: string,
    data?: unknown,
    fakeAi = true,
  ) => ({ name, value, detail, fakeAi, ...(data ? { data } : {}) });
  const run = (
    check: string,
    checksCatches = 0,
    falseWithTag = 0,
    taggedCatches = 0,
  ) =>
    score(
      check,
      checksCatches,
      `${check}: baseline 0 of 1, checks ${checksCatches} of 1, false with tag ${falseWithTag}`,
      {
        check,
        baselineCatches: 0,
        checksCatches,
        falseWithTag,
        taggedCatches,
      },
    );
  assert.deepStrictEqual(scores, [
    score(SCORE.catchesBaseline, 0, "0 of 7 · none", {
      byCheck: none,
      possible: 7,
      reviews: perReview,
    }),
    score(SCORE.catchesChecks, 1, "1 of 7 · C3 1", {
      byCheck: { ...none, C3: 1 },
      possible: 7,
    }),
    score(SCORE.falseBaseline, 1, "c1-fixed 1 · P3 apart: 1", {
      byChange: { "c1-fixed": 1 },
      p3: 1,
      p3ByChange: { "c1-fixed": 1 },
    }),
    score(SCORE.falseChecks, 2, "c1-fixed 2 · P3 apart: 1", {
      byChange: { "c1-fixed": 2 },
      p3: 1,
      p3ByChange: { "c1-fixed": 1 },
    }),
    score(SCORE.falseTagged, 1, "C1 1", { byCheck: { ...none, C1: 1 } }),
    score(
      SCORE.falseUntagged,
      1,
      "a false finding without an id cannot be pinned on one check",
    ),
    score(SCORE.taggedCatches, 1, "C3 1", { byCheck: { ...none, C3: 1 } }),
    score(SCORE.otherBaseline, 1, "on the seeded lines but below P2: C3 1", {
      lowAtSeed: { ...none, C3: 1 },
    }),
    score(SCORE.otherChecks, 0, "on the seeded lines but below P2: none", {
      lowAtSeed: none,
    }),
    score(SCORE.usageBaseline, 100, "100 in, 10 out, 3 calls, $0.7500", {
      tokensIn: 100,
      tokensOut: 10,
      usd: 0.75,
      calls: 3,
    }),
    score(SCORE.usageChecks, 110, "110 in, 11 out, 3 calls, cost unknown", {
      tokensIn: 110,
      tokensOut: 11,
      usd: null,
      calls: 3,
    }),
    score(
      SCORE.systemPrompt,
      60,
      "100 characters without the checks, 160 with them",
      { baseline: 100, checks: 160 },
      false,
    ),
    score(SCORE.unfinished, 2, "clean-2 baseline, clean-1 checks"),
    score(SCORE.codegraph, 2, "because"),
    run("C1", 0, 1),
    run("C2"),
    run("C3", 1, 0, 1),
    run("C4"),
    run("C5"),
    run("C6"),
    run("C7"),
  ]);
});
