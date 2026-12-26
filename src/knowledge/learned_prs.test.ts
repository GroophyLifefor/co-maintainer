import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatLearnedPrs,
  learnedPrs,
  parseLearnedPrs,
} from "./learned_prs.ts";

test("a first build lists what it read, sorted and once each, and is complete", () => {
  assert.deepEqual(learnedPrs([30, 4, 30], false, undefined), {
    prs: [4, 30],
    complete: true,
  });
});

test("a build on an earlier one adds the earlier list and keeps its completeness", () => {
  assert.deepEqual(learnedPrs([4], true, { prs: [2, 4], complete: true }), {
    prs: [2, 4],
    complete: true,
  });
  assert.deepEqual(learnedPrs([4], true, { prs: [2], complete: false }), {
    prs: [2, 4],
    complete: false,
  });
});

test("a build on an earlier one that left no list is not complete", () => {
  assert.deepEqual(learnedPrs([4], true, undefined), {
    prs: [4],
    complete: false,
  });
});

test("a list left over without an earlier build is not carried", () => {
  assert.deepEqual(learnedPrs([4], false, { prs: [9], complete: false }), {
    prs: [4],
    complete: true,
  });
});

test("the file reads back what was written, and anything else is undefined", () => {
  const list = { prs: [1, 7], complete: true };
  assert.deepEqual(parseLearnedPrs(formatLearnedPrs(list)), list);
  for (const text of [
    "",
    "not json",
    "null",
    "[]",
    '{"prs":[1]}',
    '{"prs":"1","complete":true}',
    '{"prs":[0],"complete":true}',
    '{"prs":[1.5],"complete":true}',
    '{"prs":[1],"complete":"yes"}',
  ]) {
    assert.equal(parseLearnedPrs(text), undefined, text);
  }
});
