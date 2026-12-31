/** Pins the whole HTML of the pull request page, from the heading to the page
 * scripts, and the `<title>` and menu around it. The expected page is in
 * `pr_html.expected.xml`. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { insertJob, setJobStatus } from "../../store/jobs.ts";
import { isolateTestFile } from "../../testing/locations.ts";
import { setRepoView } from "../../util/repo_scope.ts";
import { inPermitScope, setAnswers } from "../allows.ts";
import { renderPr } from "./pr.ts";

isolateTestFile();

const EXPECTED = new URL("./pr_html.expected.xml", import.meta.url);
const REPO = "acme/widgets";

type Data = Parameters<typeof renderPr>[2];
type Review = Data["reviews"][number];

const NO_EXTENSIONS = { results: [], findings: [] };

function finding(id: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    severity: "P1",
    path: "src/time.ts",
    line_from: 4,
    line_to: 6,
    title: "[P1] `src/time.ts` returns <seconds>",
    body_md: "Seconds, **not** milliseconds.",
    references_json: null,
    state: "open",
    close_reason: null,
    carried_from_finding_id: null,
    first_seen_review_id: null,
    posted_comment_id: null,
    thread_comment_id: null,
    ...patch,
  };
}

function review(id: string, patch: Record<string, unknown> = {}): Review {
  return {
    id,
    job_id: `job-${id}`,
    round: 1,
    status: "posted",
    trigger: null,
    scope: "whole-pr",
    head_sha: "aaaaaaa1111",
    created_at: "2026-01-02T03:04:05.000Z",
    findings_count: 0,
    findings: [],
    extensions: NO_EXTENSIONS,
    cost: 0.01,
    cost_status: "known",
    cost_note: null,
    billed_to: "server",
    ...patch,
  } as unknown as Review;
}

/** Newest first, the way `prDetail` lists them. */
const REVIEWS: Review[] = [
  review("failed", { round: 4, status: "failed", head_sha: null }),
  review("canceled", { round: 3, status: "canceled" }),
  review("unposted", {
    round: 2,
    status: "not_posted",
    scope: "incremental",
    head_sha: "ccccccc3333",
    findings_count: 1,
    findings: [finding("f4", { path: null, line_from: null, line_to: null })],
  }),
  // The same round attempted twice, so the second one gets its own anchor.
  review("second", {
    round: 2,
    scope: "incremental",
    head_sha: "bbbbbbb2222",
    findings_count: 3,
    findings: [
      finding("f2b", {
        state: "closed",
        close_reason: "fixed",
        carried_from_finding_id: "f2",
      }),
      finding("f1b", {
        carried_from_finding_id: "f1",
        first_seen_review_id: "first",
        thread_comment_id: "555001",
        references_json: JSON.stringify([{ kind: "system" }]),
      }),
      finding("f3", {
        severity: "P3",
        state: "closed",
        close_reason: "withdrawn",
      }),
    ],
  }),
  review("first", {
    findings_count: 2,
    findings: [finding("f1"), finding("f2", { severity: "P2" })],
  }),
  review("clean", { round: 0, trigger: "import" }),
];

function data(patch: Partial<Data> = {}): Data {
  return {
    prNumber: 136,
    incremental: true,
    coverage: "Part of the change was not read.\n\n- `big.ts` is too large",
    reviews: REVIEWS,
    ...patch,
  };
}

/** The page without the parts the shell owns (styles, client script). */
async function page(response: Response) {
  const html = await response.text();
  const title = html.match(/<title>.*?<\/title>/)![0];
  const main = html.slice(
    html.indexOf('<main class="main"'),
    html.indexOf("</main>"),
  );
  const current = [...html.matchAll(/<a [^>]*aria-current="page"[^>]*>/g)]
    .map((found) => found[0])
    .join("\n");
  return `${title}\n${current}\n${main}`;
}

test("the pull request page renders the same HTML", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-01-10T00:00:00.000Z"),
  });
  await openAppDb();
  try {
    insertJob({ id: "job-failed", type: "review", repo: REPO, prNumber: 136 });
    setJobStatus("job-failed", "failed", {
      error: "Error: The model <m> did not answer\n    at run",
    });
    const pages = [
      await page(renderPr("ada", REPO, data(), "Rename <format>")),
      // No review yet, no title, a repository that reads the whole PR.
      await page(
        renderPr(
          "ada",
          REPO,
          data({ reviews: [], coverage: "", incremental: false }),
        ),
      ),
      // A failed round only: nothing to list, but a Reviews table.
      await page(
        renderPr("ada", REPO, data({ reviews: [REVIEWS[0]!], coverage: "" })),
      ),
      // A user who may neither run a review nor see costs.
      await inPermitScope(() => {
        setAnswers({ plain: new Set(), repos: new Map(), teams: new Set() });
        setRepoView({
          visible: new Set([REPO]),
          led: new Set(),
          costs: new Set(),
          linked: true,
          failed: false,
          sso: false,
        });
        return page(renderPr("ada", REPO, data()));
      }),
    ];
    const got = `${pages.join("\n<!-- next page -->\n")}\n`;
    if (process.env.UPDATE_EXPECTED) writeFileSync(EXPECTED, got);
    assert.equal(got, readFileSync(EXPECTED, "utf8"));
  } finally {
    await closeAppDb();
  }
});

test("a failed review whose job cannot be read fails the page", () => {
  assert.throws(
    () => renderPr("ada", REPO, data()),
    /^Error: app\.db is not open/,
  );
});
