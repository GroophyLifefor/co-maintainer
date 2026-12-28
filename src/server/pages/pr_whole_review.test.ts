/** The pull request page of a repository that reviews only what changed
 * offers one review of the whole pull request, and names what is not covered
 * with the review's own words. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withDashboard, type PageGet } from "../../testing/dashboard_pages.ts";
import {
  activateRepo,
  getRepo,
  updateRepoSettings,
} from "../../store/repos.ts";
import { insertReview, setReviewStatus } from "../../store/reviews.ts";
import { getOrCreatePrSubject, setCoverageGaps } from "../../store/subjects.ts";
import { getJob } from "../../store/jobs.ts";
import {
  coverageGapLines,
  type CoverageGap,
} from "../../review/coverage_gaps.ts";
import { markdown } from "./layout.ts";
import { KNOWN_COST } from "../../testing/fixtures/cost.ts";

const REPO = "acme/widgets";
const PAGE = `/repos/${REPO}/pulls/5`;

const GAPS: CoverageGap[] = [
  { kind: "file", path: "src/big.ts", round: 2, head: "bbbbbbb2222" },
  {
    kind: "difference",
    since: "aaaaaaa1111",
    reason: "gone",
    round: 3,
    head: "ccccccc3333",
  },
  { kind: "companion", round: 3, head: "ccccccc3333" },
];

function seed(scope: "incremental" | "whole-pr", gaps: CoverageGap[] = []) {
  activateRepo(REPO, 9);
  updateRepoSettings(REPO, { review_scope: scope });
  insertReview({
    id: "r1",
    repo: REPO,
    prNumber: 5,
    jobId: "job-r1",
    headSha: "aaaaaaa1111",
    baseSha: "base",
    scope: "whole-pr",
    model: "m",
    round: 1,
  });
  setReviewStatus("r1", "posted", { findings_count: 0, ...KNOWN_COST(0.01) });
  setCoverageGaps(getOrCreatePrSubject(REPO, 5).id, gaps);
}

/** Runs the page's script against a stub document and clicks `id`. */
function click(html: string, id: string): unknown[][] {
  const script = html.split("<script>").at(-1)!.split("</script>")[0]!;
  const handlers = new Map<string, () => void>();
  const button = (name: string) => ({
    addEventListener: (event: string, handler: () => void) => {
      if (event === "click") handlers.set(name, handler);
    },
  });
  const posts: unknown[][] = [];
  new Function("document", "window", "location", "postAndGo", script)(
    {
      getElementById: (name: string) =>
        html.includes(`id="${name}"`) ? button(name) : null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    { addEventListener: () => {} },
    { hash: "" },
    (...args: unknown[]) => posts.push(args),
  );
  const handler = handlers.get(id);
  assert.ok(handler, `${id} has a click handler`);
  handler();
  return posts;
}

async function page(get: PageGet): Promise<string> {
  const { status, html } = await get(PAGE);
  assert.equal(status, 200);
  return html;
}

const WHOLE =
  /<button[^>]* id="again-whole">Review the whole pull request<\/button>/;

test("incremental scope: the button sits next to Review again and starts one whole review", async () => {
  await withDashboard(
    async (get, send) => {
      seed("incremental");
      const html = await page(get);
      assert.match(html, WHOLE);
      assert.match(
        html,
        /id="again">Review again<\/button><button[^>]* id="again-whole">/,
      );
      // Each of the three buttons takes the whole line on a phone.
      assert.match(html, /<div class="actions full"><button[^>]* id="again">/);
      // Review again is unchanged: it asks for no full review.
      const again = click(html, "again");
      assert.deepEqual(again[0]![1], {});
      const plain = await send("POST", again[0]![0] as string, again[0]![1]);
      assert.equal(
        JSON.parse(getJob(plain.json.jobId as string)!.args).full,
        undefined,
      );

      const posts = click(html, "again-whole");
      assert.equal(posts.length, 1);
      const [url, body, next] = posts[0]!;
      assert.equal(url, `/api/repos/${REPO}/pulls/5/review`);
      assert.deepEqual(body, { scope: "whole-pr" });
      assert.equal(next, "/activity");
      const response = await send("POST", url as string, body);
      assert.equal(response.status, 200);
      const job = getJob(response.json.jobId as string)!;
      assert.equal(job.pr_number, 5);
      assert.equal(JSON.parse(job.args).full, true);
      // The setting is not changed by the request.
      assert.equal(getRepo(REPO)?.review_scope, "incremental");
    },
    { ai: "openrouter", token: "k" },
  );
});

test("whole-pr scope: no button, Review again already reads everything", async () => {
  await withDashboard(async (get) => {
    seed("whole-pr");
    const html = await page(get);
    assert.match(html, /id="again">Review again<\/button>/);
    assert.doesNotMatch(html, WHOLE);
    assert.doesNotMatch(html, /<button[^>]* id="again-whole"/);
    // Two buttons fit one line.
    assert.match(html, /<div class="actions"><button[^>]* id="again">/);
  });
});

test("what is not covered is named above the findings with the review's words", async () => {
  await withDashboard(async (get) => {
    seed("incremental", GAPS);
    const html = await page(get);
    const card = html.indexOf('id="coverage"');
    const findings = html.indexOf('id="findings"');
    assert.ok(card > 0 && card < findings, "the card is above the findings");
    assert.ok(
      html.includes(
        "This pull request is not approved until a review of the whole pull request reads what these rounds left out:",
      ),
    );
    // Every line the review posts, rendered the same way.
    const lines = coverageGapLines(GAPS);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      const item = markdown(line).match(/<li>(.*)<\/li>/s)![1]!;
      assert.ok(html.includes(item), `missing: ${item}`);
    }
  });
});

test("nothing is said when everything is covered", async () => {
  await withDashboard(async (get) => {
    seed("incremental");
    const html = await page(get);
    assert.doesNotMatch(html, /id="coverage"/);
    assert.doesNotMatch(html, /Not covered/);
  });
});

test("the review route refuses a scope other than whole-pr", async () => {
  await withDashboard(
    async (_get, send) => {
      seed("incremental");
      for (const scope of ["incremental", "everything", 1, null]) {
        const response = await send(
          "POST",
          `/api/repos/${REPO}/pulls/5/review`,
          {
            scope,
          },
        );
        assert.equal(response.status, 422, JSON.stringify(scope));
      }
    },
    { ai: "openrouter", token: "k" },
  );
});
