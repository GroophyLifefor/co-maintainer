import assert from "node:assert/strict";
import { test } from "node:test";
import { mapWithLimit } from "./map_limit.ts";

test("mapWithLimit keeps input order and never runs more than the limit", async () => {
  let running = 0;
  let peak = 0;
  const out = await mapWithLimit([5, 1, 4, 2, 3], 2, async (value) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, value));
    running--;
    return value * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});

test("mapWithLimit rejects on the first failure and the other workers go on", async () => {
  const started: number[] = [];
  let finished!: () => void;
  const last = new Promise<void>((resolve) => (finished = resolve));
  await assert.rejects(
    mapWithLimit([0, 1, 2, 3], 2, async (value, index) => {
      started.push(index);
      if (value === 0) throw new Error("boom");
      await new Promise((resolve) => setImmediate(resolve));
      if (value === 3) finished();
    }),
    /boom/,
  );
  await last;
  assert.deepEqual(started, [0, 1, 2, 3]);
});

test("mapWithLimit returns an empty list without calling the function", async () => {
  let calls = 0;
  const out = await mapWithLimit([], 3, async () => ++calls);
  assert.deepEqual(out, []);
  assert.equal(calls, 0);
});

test("mapWithLimit runs one call at a time for a limit of 0, below 0 or NaN", async () => {
  for (const limit of [0, -3, Number.NaN]) {
    let running = 0;
    let peak = 0;
    const out = await mapWithLimit([1, 2, 3], limit, async (value) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      return value;
    });
    assert.deepEqual(out, [1, 2, 3], `limit ${limit}`);
    assert.equal(peak, 1, `limit ${limit}`);
  }
});

test("mapWithLimit hands a failure to onError and goes on", async () => {
  const failed: [string, number][] = [];
  const out = await mapWithLimit(
    [1, 2, 3],
    2,
    async (value) => {
      if (value === 2) throw new Error("boom");
      return value;
    },
    {
      onError: (error, item) => failed.push([(error as Error).message, item]),
    },
  );
  assert.deepEqual(out, [1, undefined, 3]);
  assert.deepEqual(failed, [["boom", 2]]);
});

test("mapWithLimit rejects when onError throws", async () => {
  await assert.rejects(
    mapWithLimit(
      [1],
      1,
      async () => {
        throw new Error("boom");
      },
      {
        onError: (error) => {
          throw error;
        },
      },
    ),
    /boom/,
  );
});
