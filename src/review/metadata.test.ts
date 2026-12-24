import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isOwnReviewBody,
  isReviewOfJob,
  METADATA_LINES,
  metadataLinesFrom,
  reviewMetadataProblem,
  withReviewMarker,
} from "./metadata.ts";

const shownOf = (value: unknown) => [...metadataLinesFrom(value)];

test("unset, blank and all show every line, none shows nothing", () => {
  for (const value of [undefined, "", "  ", "all"]) {
    assert.deepEqual(shownOf(value), [...METADATA_LINES]);
  }
  assert.deepEqual(shownOf("none"), []);
});

test("a list shows the named lines only, and a mistyped value shows none", () => {
  assert.deepEqual(shownOf(" Coverage, duration "), ["duration", "coverage"]);
  assert.deepEqual(shownOf("non"), []);
  assert.deepEqual(shownOf("model,excludd"), ["model"]);
  assert.deepEqual(shownOf("all,model"), []);
  assert.deepEqual(shownOf("none,model"), []);
});

test("set and the dashboard refuse a name that is not a line", () => {
  for (const value of ["all", "none", "model,duration", "extensions"]) {
    assert.equal(reviewMetadataProblem(value), undefined, value);
  }
  for (const value of ["", ",", "models", "none,model", "all,model"]) {
    assert.ok(reviewMetadataProblem(value), value);
  }
});

test("the marker is added only without the Activity or version line", () => {
  assert.equal(
    withReviewMarker("body", "job-1", metadataLinesFrom("all")),
    "body",
  );
  assert.equal(
    withReviewMarker("body", "job-1", metadataLinesFrom("activity,version")),
    "body",
  );
  for (const value of ["none", "activity", "version"]) {
    const marked = withReviewMarker("body", "job-1", metadataLinesFrom(value));
    assert.notEqual(marked, "body", value);
    assert.ok(isOwnReviewBody(marked), value);
    assert.ok(isReviewOfJob(marked, "job-1"), value);
    assert.ok(!isReviewOfJob(marked, "job-2"), value);
  }
});

test("another body is not taken for a review", () => {
  assert.equal(isOwnReviewBody("Lint passed."), false);
  assert.equal(isReviewOfJob("Lint passed.", "job-1"), false);
});
