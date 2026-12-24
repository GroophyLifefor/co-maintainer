/** A review comment on a file GitHub sends no patch for is refused with 422.
 * The review is posted once more with that comment in its body, so the other
 * inline comments are not lost. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Json } from "../../types.ts";
import { finding } from "./fake_ai.ts";
import {
  type Flow,
  type FlowResult,
  type Printer,
  type RunSettings,
  runFlow,
  type Sim,
} from "./flow.ts";
import { INIT_AI } from "./flows/init.ts";
import { type GithubWrite, MAX_PATCH_LINES } from "./github.ts";
import { SAMPLE_REPO, SAMPLE_REPO_NAME } from "./sample_repo.ts";

const HEADING = "Comments on files without a diff";
const LARGE = "src/large.ts";
const LARGE_LINE = 1234;
const LARGE_TEXT = "The large table repeats one of its keys";
const SMALL_TEXT = "The sum ignores its second argument";

/** Longer than GitHub shows, so the file is listed without a `patch`. */
const LARGE_SOURCE = Array.from(
  { length: MAX_PATCH_LINES + 10 },
  (_, index) => `export const value${index} = ${index};\n`,
).join("");

const SMALL_FINDING = finding({
  path: "src/math.ts",
  line: 2,
  title: SMALL_TEXT,
  severity: "P1",
  blocking: true,
});

const LARGE_FINDING = finding({
  path: LARGE,
  line: LARGE_LINE,
  title: LARGE_TEXT,
  severity: "P1",
  blocking: true,
});

const quiet: Printer = { step() {}, check() {}, score() {} };

const settings = (): RunSettings => ({
  mode: "fake",
  provider: "openrouter",
  lowModel: "simulate/low",
  highModel: "simulate/high",
  origin: performance.now(),
});

type Outcome = {
  /** Review POSTs GitHub answered, without those a planned fault refused. */
  reviewPosts: GithubWrite[];
  issuePosts: GithubWrite[];
  status?: string;
  postedFallback?: number;
  postedReviewId?: string | null;
  findings: { path: string | null; postedCommentId: string | null }[];
  /** The comments GitHub holds on the diff, by id and path. */
  inline: { id: string; path: string }[];
};

/** init, then a pull request changing `src/math.ts` and adding a file too
 * large to carry a patch, reviewed with `findings`. `refused` makes GitHub
 * answer 422 to that many review POSTs. */
async function review(findings: Json[], refused = 0): Promise<Outcome> {
  const outcome: Outcome = {
    reviewPosts: [],
    issuePosts: [],
    findings: [],
    inline: [],
  };
  const flow: Flow = {
    name: "review-no-patch",
    description: "test fixture",
    ai: [...INIT_AI, { job: "review_pull_request", reply: { findings } }],
    steps: [
      {
        name: "init",
        async run(sim: Sim) {
          sim.repo(SAMPLE_REPO_NAME);
          const { runInitOrRemake } = await import("../../services/setup.ts");
          await runInitOrRemake(
            sim.options({ command: "init", repo: SAMPLE_REPO_NAME }),
          );
        },
      },
      {
        name: "review",
        async run(sim: Sim) {
          if (refused > 0) {
            sim.faults.add({
              target: "github",
              kind: 422,
              method: "POST",
              path: /\/reviews$/,
              times: refused,
            });
          }
          await sim.server.start();
          const { updateRepoSettings } = await import("../../store/repos.ts");
          updateRepoSettings(SAMPLE_REPO_NAME, { auto_review: 1 });
          const pull = sim.github.openPull(SAMPLE_REPO_NAME, {
            title: "Change add",
            files: {
              "src/math.ts": SAMPLE_REPO["src/math.ts"]!.replace("a + b", "a"),
              [LARGE]: LARGE_SOURCE,
            },
          });
          await sim.server.deliver(
            "pull_request",
            sim.server.payloads.pullRequest(pull, "opened"),
          );
          await sim.server.runJobs();

          outcome.reviewPosts = sim.github.writesTo(/\/reviews$/, "POST");
          outcome.issuePosts = sim.github.writesTo(
            /\/issues\/\d+\/comments$/,
            "POST",
          );
          outcome.inline = sim.github.comments
            .filter((comment) => comment.kind === "review")
            .map((comment) => ({
              id: String(comment.id),
              path: String(comment.path),
            }));
          const { listReviewsForPr } = await import("../../store/reviews.ts");
          const { listFindingsForReview } =
            await import("../../store/findings.ts");
          const row = listReviewsForPr(SAMPLE_REPO_NAME, pull.number)[0];
          assert.ok(row, "no review was stored");
          outcome.status = row.status;
          outcome.postedFallback = row.posted_fallback;
          outcome.postedReviewId = row.posted_review_id;
          outcome.findings = listFindingsForReview(row.id).map((item) => ({
            path: item.path,
            postedCommentId: item.posted_comment_id,
          }));
        },
      },
    ],
  };
  const result: FlowResult = await runFlow(flow, settings(), quiet);
  assert.ok(
    result.passed,
    JSON.stringify([
      result.steps.filter((step) => !step.ok),
      result.checks.filter((check) => !check.ok),
    ]),
  );
  return outcome;
}

type ReviewPost = { body: string; comments: { path: string; line: number }[] };

const payload = (write: GithubWrite) => write.body as ReviewPost;
const paths = (write: GithubWrite) =>
  payload(write).comments.map((comment) => comment.path);
const statuses = (writes: GithubWrite[]) => writes.map((write) => write.status);

test("a comment on a file without a patch moves into the review body and the others stay inline", async () => {
  const outcome = await review([SMALL_FINDING, LARGE_FINDING]);

  assert.deepEqual(statuses(outcome.reviewPosts), [422, 200]);
  const second = outcome.reviewPosts[1]!;
  assert.deepEqual(paths(second), ["src/math.ts"]);
  assert.equal(outcome.issuePosts.length, 0, "no issue comment fallback");

  const body = payload(second).body;
  const at = body.indexOf(HEADING);
  assert.ok(at >= 0, `no "${HEADING}" heading in:\n${body}`);
  const moved = body.slice(at);
  for (const part of [LARGE, String(LARGE_LINE), LARGE_TEXT]) {
    assert.ok(moved.includes(part), `"${part}" is not under the heading`);
  }

  assert.equal(outcome.status, "posted");
  assert.equal(outcome.postedFallback, 0);
  assert.equal(outcome.postedReviewId, String(second.id));
  assert.deepEqual(
    outcome.inline.map((comment) => comment.path),
    ["src/math.ts"],
  );
  const small = outcome.findings.find((item) => item.path === "src/math.ts");
  assert.equal(small?.postedCommentId, outcome.inline[0]!.id);
});

test("a second 422 falls back to one issue comment", async () => {
  const outcome = await review([SMALL_FINDING, LARGE_FINDING], 2);

  // The flow only passes when both planned 422s happened. A refused fault is
  // not among the writes, so a write here would be a third review POST.
  assert.deepEqual(statuses(outcome.reviewPosts), []);
  assert.equal(outcome.issuePosts.length, 1);
  const body = (outcome.issuePosts[0]!.body as { body: string }).body;
  assert.ok(!body.includes(HEADING), "today's fallback body is unchanged");
  assert.equal(outcome.status, "posted");
  assert.equal(outcome.postedFallback, 1);
});

test("a review with no comment on a file without a patch is posted in one request", async () => {
  const outcome = await review([SMALL_FINDING]);

  assert.deepEqual(statuses(outcome.reviewPosts), [200]);
  assert.deepEqual(paths(outcome.reviewPosts[0]!), ["src/math.ts"]);
  assert.ok(!payload(outcome.reviewPosts[0]!).body.includes(HEADING));
  assert.equal(outcome.issuePosts.length, 0);
  assert.equal(outcome.postedFallback, 0);
});

test("a 422 with no comment on a file without a patch goes straight to the issue comment", async () => {
  const outcome = await review([SMALL_FINDING], 1);

  // The one planned 422 is not among the writes, so a write here would be a
  // second review POST.
  assert.deepEqual(statuses(outcome.reviewPosts), []);
  assert.equal(outcome.issuePosts.length, 1);
  assert.equal(outcome.postedFallback, 1);
});
