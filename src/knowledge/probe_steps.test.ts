import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { analyzeProbe, type PullCounts } from "./probe.ts";
import type { Json } from "../types.ts";

const expectedFile = new URL("./probe_steps.expected.json", import.meta.url);

type Input = Parameters<typeof analyzeProbe>;

function years(entries: [number, number][]): PullCounts {
  return {
    total: entries.reduce((sum, [, count]) => sum + count, 0),
    byYear: new Map(entries),
  };
}

function history(count: number, merges = 0, conventional = true): Json[] {
  return Array.from({ length: count }, (_, index) => ({
    commit: {
      message:
        index < merges ? "Merge x" : conventional ? "fix: x" : "plain change",
    },
  }));
}

function samples(sizes: number[]): Json[] {
  return sizes.map((size) => ({ additions: size, deletions: 0 }));
}

const spread = years([
  [2027, 10],
  [2026, 20],
  [2024, 0],
  [2023, 100],
  [2022, 100],
  [2021, 100],
]);
const tail = samples([1, 2, 3, 4, 5, 6, 7, 8, 950, 5000]);

/** One input for each branch of the report and its reasons. */
const cases: Record<string, Input> = {
  empty: [{}, [], [], []],
  listedPullRequests: [
    { default_branch: "trunk" },
    [{ updated_at: "2027-01-01T00:00:00Z" }],
    [{}],
    history(8, 3),
  ],
  olderWindow: [
    {},
    years([
      [2027, 100],
      [2026, 200],
      [2021, 10],
    ]),
    tail,
    history(8, 6),
  ],
  recentRelease: [
    { latest_release_at: "2026-10-01T00:00:00Z" },
    years([
      [2027, 80],
      [2026, 80],
      [2020, 40],
    ]),
    samples([10, 10, 10, 10, 10, 10, 10, 10, 10, 10]),
    history(1),
  ],
  commitWindow: [
    {},
    years([]),
    samples([5]),
    [...history(400), ...history(100, 0, false)],
  ],
  sampledHistory: [{}, years([]), [], history(400, 100), 4000],
  noisyHistory: [{}, spread, [], history(400, 320), 900],
};

/** JSON drops a key whose value is undefined, so it is written out. */
function written(value: unknown): string {
  return `${JSON.stringify(
    value,
    (_, item) => (item === undefined ? "(undefined)" : item),
    2,
  )}\n`;
}

test("analyzeProbe returns the pinned result for each branch", () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-15") });
  try {
    const results = Object.fromEntries(
      Object.entries(cases).map(([name, input]) => [
        name,
        analyzeProbe(...input),
      ]),
    );
    if (process.env.UPDATE_EXPECTED) {
      writeFileSync(expectedFile, written(results));
    }
    assert.equal(written(results), readFileSync(expectedFile, "utf8"));
  } finally {
    mock.timers.reset();
  }
});
