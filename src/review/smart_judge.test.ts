import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeRequest, parseVerdict } from "./smart_judge.ts";

test("a verdict is one of the two answers with a reason", () => {
  assert.deepEqual(
    parseVerdict('```json\n{"read": "changes", "reason": "a typo."}\n```'),
    { read: "changes", reason: "a typo" },
  );
  assert.equal(parseVerdict('{"read": "some", "reason": "x"}'), undefined);
  assert.equal(parseVerdict('{"read": "whole"}'), undefined);
  assert.equal(parseVerdict("whole"), undefined);
});

test("the reason stays one line that links nowhere", () => {
  const verdict = parseVerdict(
    JSON.stringify({
      read: "whole",
      reason: "see [this](https://example.com/x)\n# now",
    }),
  );
  assert.equal(verdict?.reason, "see this( now");
});

test("large patches are cut and named as not shown", () => {
  const request = judgeRequest({
    title: "t",
    body: "",
    pull: [],
    openFindings: [],
    changes: Array.from({ length: 10 }, (_, index) => ({
      filename: `f${index}`,
      patch: "+x\n".repeat(10_000),
    })),
  });
  assert.ok(request.prompt.length < 45_000, String(request.prompt.length));
  assert.match(request.prompt, /\[not shown\]/);
});

test("many files and findings do not grow the question without end", () => {
  const files = Array.from({ length: 5_000 }, (_, index) => ({
    filename: `f${index}`,
  }));
  const request = judgeRequest({
    title: "t",
    body: "",
    pull: files,
    changes: files,
    openFindings: Array.from(
      { length: 5_000 },
      (_, index) => `finding ${index}`,
    ),
  });
  assert.ok(request.prompt.length < 30_000, String(request.prompt.length));
  assert.equal(request.prompt.match(/and 4800 more files/g)?.length, 2);
  assert.doesNotMatch(request.prompt, /finding 4999/);
});

test("no string from outside can push the question past its ceiling", () => {
  const long = "x".repeat(100_000);
  const files = Array.from({ length: 300 }, (_, index) => ({
    filename: `${long}/${index}.ts`,
    status: long,
    changes: 1,
    patch: long,
  }));
  const request = judgeRequest({
    title: long,
    body: long,
    changes: files,
    pull: files,
    openFindings: [long, long],
  });
  assert.ok(request.prompt.length < 75_000, String(request.prompt.length));
  assert.match(request.prompt, /\/0\.ts \(/);
  assert.match(request.prompt, /and \d+ more files/);
});
