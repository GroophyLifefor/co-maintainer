import { allows } from "../allows.ts";
import {
  escapeHtml,
  html,
  layout,
  markdown,
  plural,
  skSlot,
  text,
  when,
} from "./layout.ts";
import { formatCost, formatCostTotal, totalOfRows } from "./cost.ts";
import { seesCost } from "../../util/repo_scope.ts";
import type { prDetail } from "../../services/dashboard.ts";
import { extensionCostNote, renderExtensionResults } from "./extensions.ts";
import { referencesHtml } from "./references.ts";
import { icon } from "./ui.ts";
import {
  dsBadge,
  dsCard,
  dsEmpty,
  dsNotice,
  dsPage,
  dsRepoHead,
  dsSeverity,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import { getJob } from "../../store/jobs.ts";
import { IMPORT_TRIGGER } from "../../services/import_state.ts";
import { failureExplanation } from "./activity.ts";
import {
  titleHtml,
  findingAnchor,
  FINDING_ACTIONS_SCRIPT,
  findingActionButton,
  isOpenFinding,
  locationLink,
  severityName,
  stateBadge,
  threadLink,
} from "./finding_bits.ts";
import { scriptJson } from "./script_json.ts";

type Review = ReturnType<typeof prDetail>["reviews"][number];
type Finding = Review["findings"][number];

/** A finding carried into a later round has a newer copy there. Only the
 * newest copy of each finding counts, so a finding open for three rounds is
 * one open finding, not three. */
export function latestFindings(reviews: Review[]): Finding[] {
  const all = reviews.flatMap((review) => review.findings);
  const carried = new Set(
    all.flatMap((finding) =>
      finding.carried_from_finding_id ? [finding.carried_from_finding_id] : [],
    ),
  );
  return all.filter((finding) => !carried.has(finding.id));
}

/** The anchor of each round, `round-4`. When a round was attempted twice the
 * newest attempt, listed first, keeps the plain anchor. */
function roundAnchors(reviews: Review[]): Map<string, string> {
  const anchors = new Map<string, string>();
  const used = new Set<string>();
  for (const review of reviews) {
    let anchor = `round-${review.round}`;
    for (let n = 2; used.has(anchor); n++)
      anchor = `round-${review.round}-${n}`;
    used.add(anchor);
    anchors.set(review.id, anchor);
  }
  return anchors;
}

/** Rounds that have a findings block: a review that failed or was canceled
 * wrote nothing to list. */
function hasResult(review: Review): boolean {
  return review.status !== "failed" && review.status !== "canceled";
}

/** Why the newest review failed, in a sentence. */
function failedSentence(review: Review): string {
  const error = getJob(review.job_id)?.error ?? "";
  const line = error
    .split("\n")[0]!
    .replace(/^Error:\s*/, "")
    .trim();
  return failureExplanation(error) || line || "The review failed.";
}

/** What the Findings column of the Reviews table says for one round. */
function resultCell(review: Review, anchor: string | undefined): string {
  if (review.status === "failed") return dsBadge("danger", "Failed");
  if (review.status === "canceled") return dsBadge("warn", "Canceled");
  if (review.status === "not_posted") return dsBadge("warn", "Not posted");
  const label = plural(review.findings_count, "finding");
  return anchor
    ? `<a href="#${escapeHtml(anchor)}">${text(label)}</a>`
    : text(label);
}

/** What no round has covered yet, above the findings, with the words the
 * review on GitHub uses: its first sentence, then one line for each reason.
 * Nothing when everything was covered. */
function coverageCard(coverage: string): string {
  if (!coverage) return "";
  const [head = "", ...rest] = coverage.split("\n\n");
  return dsCard({
    title: "Not covered",
    lead: head,
    id: "coverage",
    body: `<div class="body">${markdown(rest.join("\n\n"))}</div>`,
  });
}

/** What the card heads count: the cost of all rounds, and each finding once,
 * open or closed. */
function pageTotals(reviews: Review[]) {
  const totalCost = totalOfRows(reviews);
  const latest = latestFindings(reviews);
  const openCount = latest.filter((f) => isOpenFinding(f.state)).length;
  const closedCount = latest.length - openCount;
  return { totalCost, openCount, closedCount };
}

/** One finding of a round: its state, where it is and what it says. */
function findingItem(
  fullName: string,
  n: number,
  review: Review,
  finding: Finding,
): string {
  const links = [
    locationLink(fullName, review.head_sha, finding),
    threadLink(fullName, n, finding),
  ]
    .filter(Boolean)
    .join(" ");
  const action = findingActionButton(
    finding.id,
    finding.state,
    finding.close_reason,
    fullName,
  );
  return `<article class="finding" id="${text(findingAnchor(finding.id))}" tabindex="-1">
      <div class="finding-head"><span data-state>${stateBadge(
        finding.state,
        finding.close_reason,
      )}</span>${dsSeverity(finding.severity, severityName(finding.severity))}<b>${titleHtml(
        finding.title,
      )}</b>${
        finding.first_seen_review_id
          ? `<span class="hint">Seen in an earlier round</span>`
          : ""
      }</div>
      ${links ? `<div class="where">${links}</div>` : ""}
      <div class="body">${markdown(finding.body_md)}</div>
      ${referencesHtml(finding.references_json)}
      ${action ? `<div>${action}</div>` : ""}
    </article>`;
}

/** Everything one round lists: its findings, then its extension results. */
function findingList(fullName: string, n: number, review: Review): string {
  // Open first, then closed, each with its own badge.
  const sorted = [
    ...review.findings.filter((f) => isOpenFinding(f.state)),
    ...review.findings.filter((f) => !isOpenFinding(f.state)),
  ];
  const items = sorted.length
    ? sorted
        .map((finding) => findingItem(fullName, n, review, finding))
        .join("")
    : `<div class="finding">${dsEmpty({
        title: "No findings",
        lead: "This review did not report anything to fix.",
        icon: "circle-check",
      })}</div>`;
  return `${items}${renderExtensionResults(review.extensions)}`;
}

/** The findings, one fold per round, the newest open. */
function findingsBlock(
  fullName: string,
  n: number,
  reviews: Review[],
  anchors: Map<string, string>,
): string {
  const rounds = reviews.filter(hasResult);
  return rounds.length === 0
    ? dsEmpty({
        title: "No findings",
        lead: "Run a review to post findings on this pull request.",
        icon: "flag",
      })
    : rounds
        .map(
          (review, index) =>
            `<details class="fold round${index === 0 ? " first" : ""}" id="${text(anchors.get(review.id))}"${index === 0 ? " open" : ""}>
        <summary>${icon("chevron-right", "chev")}<span>Round ${text(review.round)} · <code>${text(
          (review.head_sha ?? "").slice(0, 7),
        )}</code></span><span class="sub sp nowrap">${plural(review.findings.length, "finding")}</span></summary>
        <div class="fold-body flush">${findingList(fullName, n, review)}</div>
      </details>`,
        )
        .join("");
}

/** The Reviews table: one row per round, opening its log. */
function reviewsTable(
  fullName: string,
  n: number,
  reviews: Review[],
  anchors: Map<string, string>,
): string {
  return reviews.length === 0
    ? dsEmpty({
        title: "Not reviewed yet",
        lead: "Run a review to post findings on this pull request.",
        icon: "git-pull-request",
      })
    : dsTable({
        id: `prrev-${n}`,
        columns: [
          { label: "Round" },
          { label: "When" },
          { label: "Commit" },
          { label: "Looked at" },
          { label: "Findings" },
          ...(seesCost(fullName) ? [{ label: "Cost", right: true }] : []),
        ],
        rows: reviews.map((review) => {
          // An imported round ran in serverless CI, so it has no log here.
          const href =
            review.trigger === IMPORT_TRIGGER
              ? undefined
              : `/activity/${review.job_id}`;
          return {
            href,
            cells: [
              dsTitleCell(
                `Round ${text(review.round)}`,
                href,
                href ? "Open the log" : "No log",
              ),
              `<span class="nowrap">${when(review.created_at)}</span>`,
              `<code>${text((review.head_sha ?? "").slice(0, 7))}</code>`,
              text(
                review.scope === "incremental"
                  ? "Changes since the last review"
                  : "Whole pull request",
              ),
              resultCell(
                review,
                hasResult(review) ? anchors.get(review.id) : undefined,
              ),
              ...(seesCost(fullName)
                ? [
                    `<span class="t">${formatCost(review)}${extensionCostNote(review.extensions)}</span>`,
                  ]
                : []),
            ],
          };
        }),
      });
}

/** The notice above the page when the newest review failed, else nothing. */
function failedReviewNotice(newest: Review | undefined): string {
  return newest?.status === "failed"
    ? dsNotice("danger", {
        title: "The last review failed",
        body: text(failedSentence(newest)),
        actions: `<a class="btn" href="/activity/${text(newest.job_id)}">See why</a>`,
      })
    : "";
}

/** Opens the round named in the address. */
// punctuation: code, a script the page runs in the browser
const OPEN_TARGET_SCRIPT = `// A link to a round or a finding opens the round it sits in.
function openTarget() {
  var id = decodeURIComponent(location.hash.slice(1));
  var target = id ? document.getElementById(id) : null;
  if (!target) return;
  var round = target.tagName === "DETAILS" ? target : target.closest("details");
  if (round) round.open = true;
  target.scrollIntoView({ block: "start" });
}
openTarget();
window.addEventListener("hashchange", openTarget);
`;

/** The page's scripts: Review again, review the whole pull request, the
 * finding actions and opening the round named in the address. */
function pageScript(fullName: string, n: number): string {
  // punctuation: code, a script the page runs in the browser
  return `<script>
var again = document.getElementById("again");
if (again) again.addEventListener("click", function() {
  postAndGo("/api/repos/" + ${scriptJson(
    fullName,
  )} + "/pulls/${n}/review", {}, "/activity", this);
});
var whole = document.getElementById("again-whole");
if (whole) whole.addEventListener("click", function() {
  postAndGo("/api/repos/" + ${scriptJson(
    fullName,
  )} + "/pulls/${n}/review", { scope: "whole-pr" }, "/activity", this);
});
${FINDING_ACTIONS_SCRIPT}
${OPEN_TARGET_SCRIPT}</script>`;
}

/** The page around the parts built from the reviews. */
function prPage(
  username: string,
  fullName: string,
  data: ReturnType<typeof prDetail>,
  title: string | undefined,
  parts: ReturnType<typeof pageTotals> & {
    findings: string;
    table: string;
    failed: string;
  },
): Response {
  const n = data.prNumber;
  const heading = title ? `#${n} ${title}` : `#${n}`;
  return html(
    layout({
      title: `${heading} · co-maintainer`,
      username,
      active: "/",
      body: `${dsPage(
        `${dsRepoHead({
          fullName,
          tab: "pulls",
          title: heading,
          deeper: [{ label: `#${n}` }],
          lead: `${plural(data.reviews.length, "review")} on record`,
          // Three buttons do not fit one line on a phone.
          actionsFull: data.incremental && allows("review.run", fullName),
          actions: `${
            allows("review.run", fullName)
              ? `<button type="button" class="btn" id="again">Review again</button>${
                  // With whole-pr scope Review again already reads it all.
                  data.incremental
                    ? `<button type="button" class="btn" id="again-whole">Review the whole pull request</button>`
                    : ""
                }`
              : ""
          }
        <a class="btn" href="https://github.com/${text(fullName)}/pull/${n}" target="_blank" rel="noopener noreferrer">${icon("external-link")}Open on GitHub</a>`,
        })}<div class="contents" data-async>${skSlot()}${parts.failed}${coverageCard(
          data.coverage,
        )}${dsCard({
          title: "Findings",
          lead: `${parts.openCount} open, ${parts.closedCount} closed`,
          id: "findings",
          flush: true,
          body: parts.findings,
        })}${dsCard({
          title: "Reviews",
          lead: seesCost(fullName)
            ? `${formatCostTotal(parts.totalCost)} in total`
            : undefined,
          flush: true,
          body: parts.table,
        })}</div>`,
      )}
${pageScript(fullName, n)}`,
    }),
  );
}

export function renderPr(
  username: string,
  fullName: string,
  data: ReturnType<typeof prDetail>,
  /** The pull request's title, when it is known. */
  title?: string,
): Response {
  const n = data.prNumber;
  const totals = pageTotals(data.reviews);
  const anchors = roundAnchors(data.reviews);
  const findings = findingsBlock(fullName, n, data.reviews, anchors);
  const table = reviewsTable(fullName, n, data.reviews, anchors);
  const failed = failedReviewNotice(data.reviews[0]);
  return prPage(username, fullName, data, title, {
    ...totals,
    findings,
    table,
    failed,
  });
}
