/** How many remote reviews of one token may run at once. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { insertJob, setJobStatus } from "../store/jobs.ts";
import { insertRemoteToken } from "../store/remote_tokens.ts";
import { insertRemoteReview } from "../store/reviews.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { claimNextEligible, registerHandler } from "./jobs.ts";

registerHandler("remote_review", { run: async () => {} });

/** A queued remote review of `token`, on a branch of its own so that only the
 * per-token limit can hold it back. */
function queueReview(token: string, n: number): string {
  const id = `${token}-${n}`;
  insertRemoteReview({
    id: `review-${id}`,
    subjectId: `subject-${id}`,
    repo: "o/r",
    branch: `branch-${n}`,
    tokenId: token,
    tokenName: token,
    jobId: id,
    scope: "remote",
    model: "test",
  });
  insertJob({
    id,
    type: "remote_review",
    repo: "o/r",
    queueKey: `remote:o/r:branch-${n}:${token}`,
  });
  return id;
}

/** Starts what may start now and returns it. */
function claimAll(): string[] {
  const started: string[] = [];
  for (let job = claimNextEligible(); job; job = claimNextEligible()) {
    started.push(job.id);
  }
  return started.sort();
}

for (const [configured, limit] of [
  [undefined, 2],
  [1, 1],
  [3, 3],
] as const) {
  test(`with a per-token limit of ${configured ?? "the default"}, exactly ${limit} reviews of a token run`, async () => {
    await withIsolatedHome(async () => {
      await writeUserConfig({
        maxConcurrentRemoteReviewsPerToken: configured,
      });
      try {
        await openAppDb();
        insertRemoteToken("busy", "busy", "hash-busy");
        insertRemoteToken("idle", "idle", "hash-idle");
        const busy = [1, 2, 3, 4].map((n) => queueReview("busy", n));

        const first = claimAll();
        assert.equal(first.length, limit);
        // Another token is not held back by this one's limit.
        const idle = queueReview("idle", 1);
        assert.deepEqual(claimAll(), [idle]);

        // A finished review frees exactly one place.
        setJobStatus(first[0]!, "done");
        const next = claimAll();
        assert.equal(next.length, 1);
        assert.ok(busy.includes(next[0]!) && !first.includes(next[0]!));
      } finally {
        await closeAppDb();
      }
    });
  });
}
