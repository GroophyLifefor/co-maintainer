import { allows } from "../allows.ts";
import {
  capped,
  escapeHtml,
  html,
  layout,
  plural,
  skSlot,
  text,
  when,
} from "./layout.ts";
import { contradictionLine } from "../../knowledge/rule_changes.ts";
import type { RuleEventRow } from "../../store/rule_events.ts";
import { icon } from "./ui.ts";
import {
  dsBadge,
  dsCard,
  dsDl,
  dsEmpty,
  dsList,
  dsNotice,
  dsPage,
  dsRepoHead,
  dsStat,
  dsStats,
} from "./ds.ts";
import { costTotalParts } from "./cost.ts";
import { seesCost } from "../../util/repo_scope.ts";
import { COMPARE_FILE_CAP, MAX_COMMITS_COUNTED } from "../../services/drift.ts";
import type { repoOverview } from "../../services/dashboard.ts";
import { describePolicy } from "../../services/review_policy.ts";
import { policyForRepo } from "../../services/review_gate.ts";
import { reviewBlockingFrom } from "../../review/blocking.ts";
import { SEVERITY_LEGEND } from "../../pr/review_copy.ts";
import { severityMark, severityName } from "./finding_bits.ts";
import { findingsHref } from "./findings.ts";
import { readConfig } from "../../config.ts";
import { webhookReachabilityProblem } from "../../util/webhook_reachability.ts";
import { lastDeliveryForRepo } from "../../store/deliveries.ts";
import { openFailuresHref } from "../../services/open_failures.ts";
import { scriptJson } from "./script_json.ts";

/** "1 high · 1 low", most severe first, each a link to the findings list
 * filtered to that severity, so the number opens exactly those findings. */
function severityHint(
  fullName: string,
  counts: { severity: string; findings: number }[],
): string {
  return SEVERITY_LEGEND.map((entry) => {
    const n = counts.find((c) => c.severity === entry.level)?.findings ?? 0;
    return n > 0
      ? `<a href="${escapeHtml(
          findingsHref(fullName, {
            severity: entry.level,
            state: "all",
            days: 30,
          }),
        )}">${n} ${text(entry.name.toLowerCase())}</a>`
      : "";
  })
    .filter(Boolean)
    .join(" · ");
}

/** The most severe level among a review's findings, as a mark that opens
 * that round on the PR page. */
function topSeverity(href: string, levels: string[]): string {
  const top = SEVERITY_LEGEND.find((entry) => levels.includes(entry.level));
  if (!top) return "";
  const n = levels.filter((level) => level === top.level).length;
  return `<a href="${escapeHtml(href)}" class="sev ${severityMark(top.level)}">${n} ${text(
    severityName(top.level).toLowerCase(),
  )}</a>`;
}

function seconds(ms: number): string {
  if (!ms) return "None yet";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
}

export function renderRepo(
  username: string,
  data: ReturnType<typeof repoOverview>,
  webhookUrl: string,
  /** The commit watch status line, rendered by `repo_pushes.ts`. The setup
   * lives on the Pushes tab. */
  commitWatch = "",
): Response {
  const name = data.repo.full_name;
  const stats = data.stats;
  const drift = data.drift;
  const notice =
    drift &&
    (drift.prs_since > 0 || drift.prs_updated > 0 || drift.commits_since > 0)
      ? `<div data-async>${skSlot()}${dsNotice("info", {
          title: "Update recommended",
          body: `Since the guide was built: ${plural(drift.prs_since, "new pull request")}, ${plural(drift.prs_updated, "changed pull request")}, ${plural(
            capped(drift.commits_since, MAX_COMMITS_COUNTED),
            "commit",
          )}, ${plural(capped(drift.files_changed, COMPARE_FILE_CAP), "file")} changed. Use Sync to update it.`,
          icon: "refresh-cw",
        })}</div>`
      : "";
  const pulls =
    data.recentPulls.length === 0
      ? dsEmpty({
          title: "No reviews yet",
          lead: "Reviews appear here after a pull request is opened.",
          icon: "git-pull-request",
          actions: `<a class="btn sm" href="/repos/${text(name)}/pulls">Review an open pull request</a>`,
        })
      : dsList(
          data.recentPulls.map((review) => ({
            href: `/repos/${name}/pulls/${review.pr_number}`,
            title: `<a href="/repos/${text(name)}/pulls/${review.pr_number}">#${review.pr_number}</a>`,
            sub: `Reviewed ${when(review.created_at)} · ${plural(review.findings_count, "finding")}`,
            end: topSeverity(
              `/repos/${name}/pulls/${review.pr_number}#round-${review.round}`,
              review.severities,
            ),
          })),
        );
  const reach = webhookReachabilityProblem(webhookUrl);
  const last = lastDeliveryForRepo(name);
  const delivery = last ? when(last.received_at) : "never";
  const webhookNotice = reach
    ? dsNotice("danger", {
        title:
          "GitHub cannot reach this address, so automatic reviews will not arrive.",
        body: `${text(reach)} The webhook URL is <code>${text(
          webhookUrl,
        )}</code>. Last webhook delivery: ${delivery}. Change the URL in <a href="/settings">Settings</a>.`,
      })
    : !last
      ? dsNotice("info", {
          title: "No webhook delivery yet.",
          body: `GitHub has not reached this repository and the last webhook delivery is never. Open a pull request, or check the webhook URL <code>${text(
            webhookUrl,
          )}</code> in <a href="/settings">Settings</a>.`,
          icon: "info",
        })
      : "";
  const config = readConfig();
  const blocking =
    reviewBlockingFrom(
      config.repos?.[name]?.reviewBlocking ?? config.reviewBlocking,
    ) === "severity"
      ? "Severity is Critical or High"
      : "When the model says so";
  const webhookRow =
    last && !reach
      ? `${dsBadge("ok", "Receiving", { icon: "circle-check" })} Last webhook delivery: ${delivery}`
      : `${dsBadge("warn", "Not receiving", { icon: "triangle-alert" })} Last webhook delivery: ${delivery}`;
  const how = dsDl([
    {
      k: "Who",
      v: describePolicy(policyForRepo(data.repo)).map(text).join(" "),
    },
    {
      k: "Scope",
      v:
        data.repo.review_scope === "incremental"
          ? "Only what changed since the last review"
          : data.repo.review_scope === "smart"
            ? "Smart: decided for each review"
            : "The whole pull request every time",
    },
    { k: "Blocking", v: blocking },
    { k: "Webhook", v: webhookRow },
  ]);
  const auto = data.repo.auto_review === 1;
  const lead = `${
    auto ? "Reviewing pull requests automatically" : "Automatic review is off"
  } · knowledge ${
    data.repo.knowledge_built_at
      ? when(data.repo.knowledge_built_at)
      : "not built yet"
  }`;
  const costParts = costTotalParts(stats);
  // Each figure opens the list it counts. The Activity filters read `repo`
  // and `status`.
  const activityHref = `/activity?repo=${encodeURIComponent(name)}`;
  const reviewedHint = [
    plural(stats.completed, "review"),
    data.openFailures > 0
      ? `<a class="danger-text" href="${escapeHtml(openFailuresHref(name))}">${plural(
          data.openFailures,
          "open failure",
        )}</a>`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const findingTotal = data.bySeverity.reduce(
    (sum, row) => sum + row.findings,
    0,
  );
  return html(
    layout({
      title: `${name} · co-maintainer`,
      username,
      active: "/",
      body: `${dsPage(`${dsRepoHead({
        fullName: name,
        tab: "overview",
        leadHtml: lead,
        actions: `${
          allows("repo.sync", name)
            ? `<button type="button" class="btn" id="remake">${icon("refresh-cw")}Sync</button>`
            : ""
        }<a class="btn" href="https://github.com/${text(
          name,
        )}">${icon("external-link")}GitHub</a>`,
      })}${notice}${webhookNotice}
  ${dsStats([
    dsStat({
      label: "Pull requests (30d)",
      value: String(stats.pullRequests),
      href: activityHref,
      sub: reviewedHint,
      icon: "git-pull-request",
    }),
    dsStat({
      label: "Findings (30d)",
      value: String(findingTotal),
      href: findingsHref(name, { state: "all", days: 30 }),
      sub: severityHint(name, data.bySeverity) || undefined,
      icon: "flag",
    }),
    ...(seesCost(name)
      ? [
          dsStat({
            label: "Cost (30d)",
            value: costParts.value,
            sub: costParts.note ? text(costParts.note) : undefined,
            icon: "coins",
          }),
        ]
      : []),
    dsStat({
      label: "Avg. review",
      value: seconds(stats.avgDurationMs),
      icon: "timer",
    }),
  ]).replace(
    'class="stats"',
    seesCost(name) ? 'class="stats"' : 'class="grid-3"',
  )}
  <div class="grid-2">
    ${dsCard({
      title: "Recent pull requests",
      actions: `<a class="btn sm" href="/repos/${text(name)}/pulls">View all</a>`,
      body: pulls,
      flush: true,
    })}
    ${dsCard({
      title: "How it reviews",
      actions: `<a class="btn sm" href="/repos/${text(name)}/settings">Change</a>`,
      body: how,
    })}
  </div>
  ${ruleEventsCard(data.ruleEvents)}
  ${commitWatch}`)}
<script>
var repo = ${scriptJson(name)};
var remake = document.getElementById("remake");
if (remake) remake.addEventListener("click", function() {
  postAndGo("/api/repos/" + repo + "/remake", {}, "/activity", remake);
});
</script>`,
    }),
  );
}

/** Guide rules a newer rule went against, newest first, from `sync`. Left
 * out when there are none. */
function ruleEventsCard(events: RuleEventRow[]): string {
  if (events.length === 0) return "";
  const rows = events.map((event) => {
    let detail: { sources?: string[]; newest?: string; dropped?: boolean } = {};
    try {
      detail = JSON.parse(event.detail_json);
    } catch {
      // A bad row still shows its ids.
    }
    const line = contradictionLine({
      id: event.rule_id,
      by: event.by_rule_id ?? "",
      sources: Array.isArray(detail.sources) ? detail.sources : [],
      newest: typeof detail.newest === "string" ? detail.newest : "",
      dropped: detail.dropped === true,
    });
    return { title: `<span>${text(line)}</span>`, sub: when(event.at) };
  });
  return dsCard({
    title: "Guide rules that changed direction",
    body: dsList(rows),
    flush: true,
  });
}
