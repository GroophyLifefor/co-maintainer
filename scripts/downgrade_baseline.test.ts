import { test } from "node:test";
import assert from "node:assert/strict";
import { newestEarlierRelease } from "./downgrade_baseline.ts";

test("picks the highest release below the current one, by number", () => {
  const listing = JSON.stringify(["0.7.9", "0.7.10", "0.4.13", "0.7.11"]);
  assert.equal(newestEarlierRelease(listing, "0.7.11"), "0.7.10");
});

test("skips prereleases and accepts a single version printed as a string", () => {
  const listing = JSON.stringify(["0.7.1", "0.7.2-beta.1"]);
  assert.equal(newestEarlierRelease(listing, "0.7.3"), "0.7.1");
  assert.equal(newestEarlierRelease('"0.7.1"', "0.7.3"), "0.7.1");
});

test("fails with the reason when there is nothing to go back to", () => {
  assert.throws(
    () => newestEarlierRelease('["0.7.3"]', "0.7.3"),
    /no release lower than 0\.7\.3/,
  );
  assert.throws(() => newestEarlierRelease("", "0.7.3"), /did not print JSON/);
});
