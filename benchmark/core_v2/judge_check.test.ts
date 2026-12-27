import { test } from "node:test";
import assert from "node:assert/strict";
import { checkJudge, sameJudgeLine } from "./judge_check.ts";

const MODELS = [{ low: "acme/small", high: "acme/large" }];

test("a separate judge passes and the result records every model", () => {
  const check = checkJudge("other/judge", MODELS, false);
  assert.deepEqual(check, {
    judgeModel: "other/judge",
    lowModel: "acme/small",
    highModel: "acme/large",
    judgeSameAsReviewer: false,
    sameRoles: [],
  });
  assert.equal(sameJudgeLine(check), undefined);
});

for (const [role, judge] of [
  ["high", "acme/large"],
  ["low", "acme/small"],
] as const) {
  test(`a judge that is the ${role} model stops the run, naming both roles`, () => {
    assert.throws(
      () => checkJudge(judge, MODELS, false),
      (error: Error) =>
        error.message.includes(`The judge model ${judge}`) &&
        error.message.includes(`review's ${role} model`) &&
        error.message.includes(`--judge-model and --${role}-model`) &&
        error.message.includes("--allow-same-judge"),
    );
  });
}

test("one model for low, high and judge names both review roles", () => {
  assert.throws(
    () =>
      checkJudge("one/model", [{ low: "one/model", high: "one/model" }], false),
    /review's low and high model \(--judge-model and --low-model and --high-model\)/,
  );
});

test("any repo of the run counts, not only the first", () => {
  assert.throws(
    () =>
      checkJudge(
        "acme/large",
        [
          { low: "x/a", high: "x/b" },
          { low: "x/a", high: "acme/large" },
        ],
        false,
      ),
    /review's high model/,
  );
});

test("--allow-same-judge lets the run go on and marks it", () => {
  const check = checkJudge("acme/large", MODELS, true);
  assert.equal(check.judgeSameAsReviewer, true);
  assert.deepEqual(check.sameRoles, ["high"]);
  assert.match(
    sameJudgeLine(check) ?? "",
    /^SAME-MODEL JUDGED: the judge acme\/large is also the review's high model/,
  );
});

test("repos with different models are all recorded", () => {
  const check = checkJudge(
    "j/m",
    [
      { low: "x/a", high: "x/c" },
      { low: "x/a", high: "x/b" },
    ],
    false,
  );
  assert.equal(check.lowModel, "x/a");
  assert.deepEqual(check.highModel, ["x/b", "x/c"]);
});

test("a runner without our models has nothing to compare", () => {
  const check = checkJudge("acme/large", [], false);
  assert.equal(check.judgeSameAsReviewer, false);
  assert.equal(check.lowModel, null);
  assert.equal(check.highModel, null);
});
