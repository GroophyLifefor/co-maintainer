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
