import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLearnedPrs, goldPrsByRepo, initCommand } from "./leakage.ts";

const DIR = "/repos/acme/widgets";

test("gold PRs are grouped per repo, sorted and once each", () => {
  const rows = [
    { repo: "acme/widgets", pr: 40 },
    { repo: "acme/widgets", pr: 12 },
    { repo: "acme/widgets", pr: 40 },
    { repo: "acme/gadgets", pr: 12 },
  ];
  assert.deepEqual(
    [...goldPrsByRepo(rows, (row) => row.repo)],
    [
      ["acme/widgets", [12, 40]],
      ["acme/gadgets", [12]],
    ],
  );
});

test("the init command leaves every gold PR out", () => {
  assert.equal(
    initCommand("acme/widgets", [12, 40]),
    "npm run init -- acme/widgets --max-pr-months=6 --exclude-pr=12,40 --log-time --env=.env",
  );
});

test("a complete list without a gold PR passes", () => {
  assert.deepEqual(
    checkLearnedPrs(
      "acme/widgets",
      DIR,
      [12, 40],
      JSON.stringify({ prs: [1, 13, 39], complete: true }),
    ),
    { repo: "acme/widgets", goldPrs: [12, 40], learnedPrs: 3 },
  );
});

test("a list naming a gold PR stops with the repo, the gold PRs found and the commands", () => {
  assert.throws(
    () =>
      checkLearnedPrs(
        "acme/widgets",
        DIR,
        [12, 40],
        JSON.stringify({ prs: [1, 12, 40], complete: true }),
      ),
    (error: Error) => {
      assert.match(error.message, /Leakage check failed for acme\/widgets/);
      assert.match(error.message, /Gold PRs the guide learned from: #12, #40/);
      assert.match(error.message, /node main\.ts clear acme\/widgets/);
      assert.ok(error.message.includes(initCommand("acme/widgets", [12, 40])));
      return true;
    },
  );
});

test("a missing, unreadable or incomplete list stops the run too", () => {
  const cases: [string | undefined, RegExp][] = [
    [undefined, /LEARNED_PRS\.json is missing/],
    ["{", /is not a list of PR numbers/],
    [JSON.stringify({ prs: [1], complete: false }), /is not complete/],
  ];
  for (const [text, reason] of cases) {
    assert.throws(
      () => checkLearnedPrs("acme/widgets", DIR, [12], text),
      (error: Error) => {
        assert.match(error.message, reason);
        assert.match(error.message, /Gold PRs of acme\/widgets: #12/);
        assert.ok(error.message.includes(initCommand("acme/widgets", [12])));
        return true;
      },
    );
  }
});
