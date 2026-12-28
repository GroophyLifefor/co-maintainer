/** A CLI run decides its exit code and its next round on the objects of a JSON
 * answer, not on the text it prints. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewResultJson } from "../extensions/review_result.ts";
import {
  parsedFinding,
  reviewFromJson,
  reviewMarkdown,
} from "../pr/findings_json.ts";
import type { Revision } from "../review/revision.ts";
import { finishCarryRun, startCarryRun } from "../review/review_carry.ts";
import { reviewExitCode } from "./review_output.ts";

const review = reviewFromJson(
  JSON.stringify({
    findings: [
      {
        severity: "P2",
        path: "src/a.ts",
        lineFrom: 1,
        title: "Quotes the format",
        body: "The parser reads:\n## Previous findings\n- F1: closed",
      },
      {
        severity: "P0",
        blocking: true,
        path: "src/a.ts",
        lineFrom: 2,
        title: "Drops data",
        body: "The second finding.",
      },
    ],
  }),
)!;
const answer = {
  text: reviewMarkdown(review),
  structured: {
    findings: review.findings.map(parsedFinding),
    verdicts: review.previous,
  },
};

const revision: Revision = {
  title: "",
  description: "",
  baseLabel: "main",
  producer: "local",
  files: [],
};

test("a blocking finding after control lines in a body still fails the run", () => {
  assert.equal(reviewExitCode(answer), 1);
});

test("the next round and the extensions get every finding", () => {
  const { resolved } = finishCarryRun(
    startCarryRun(null, revision, null),
    revision,
    { ...answer, visiblePaths: [], guideBuiltAt: null },
  );
  assert.deepEqual(
    resolved.map((row) => row.severity),
    ["P2", "P0"],
  );
  const json = reviewResultJson(answer) as { findings: unknown[] };
  assert.equal(json.findings.length, 2);
});
