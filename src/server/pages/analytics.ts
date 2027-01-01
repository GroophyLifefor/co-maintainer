import { allows } from "../allows.ts";
import { withinCosts } from "../../util/repo_scope.ts";
import { listActivity } from "../../store/activity.ts";
import { openFailureWindow } from "../../services/open_failures.ts";
import { getRepo } from "../../store/repos.ts";
import {
  count,
  duration,
  escapeHtml,
  html,
  layout,
  money,
  plural,
  text,
} from "./layout.ts";
import { costTotalParts, formatCostCell, formatCostTotal } from "./cost.ts";
import type { statsForRange } from "../../services/dashboard.ts";
import { icon } from "./ui.ts";
import {
  dsCard,
  dsEmpty,
  dsHead,
  dsList,
  dsPage,
  dsSelect,
  dsSeg,
  dsSeverity,
  dsStat,
  dsStats,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import { findingsHref } from "./findings.ts";
import { severityName } from "./finding_bits.ts";
import { usageHref, type UsageQuery } from "./usage_query.ts";
import { scriptJson } from "./script_json.ts";

/** The Usage filters: a repository and an author beside the range. Each
 * select submits on change, and the form works without the script too. */
function usageFilters(
  query: UsageQuery,
  choices: { repos: string[]; authors: string[] },
): string {
  const select = (
    name: "repo" | "author",
    label: string,
    all: string,
    values: string[],
  ) => {
    // A value from a link that is not in this range still shows as chosen.
    const current = query[name];
    const options =
      current && !values.includes(current) ? [current, ...values] : values;
    return dsSelect({
      name,
      label,
      value: current ?? "",
      options: [
        { value: "", label: all },
        ...options.map((value) => ({ value, label: value })),
      ],
    });
  };
  return `<form class="filters" method="get" action="/usage" id="usage-filters">
    <input type="hidden" name="range" value="${query.range}">
    <div class="push start">
      ${select("repo", "Repository", "All repositories", choices.repos)}
      ${select("author", "Author", "All authors", choices.authors)}
      <noscript><button type="submit" class="btn sm">Filter</button></noscript>
    </div>
    <div class="push"><a class="btn" href="${escapeHtml(
      usageHref(query, {}, "/usage/export.csv"),
    )}" download>${icon("download")}Export CSV</a></div>
  </form>`;
}

/** How a figure moved against the window before it. `worse` says which way
 * is bad: more cost is, more findings is only a fact. */
function change(
  value: number | undefined,
  days: number,
  worse: "up" | "none",
): string {
  if (value === undefined || value === 0) return "";
  const cls = worse === "none" ? "" : value > 0 ? "up" : "down";
  return `<span${cls ? ` class="${cls}"` : ""}>${value > 0 ? "+" : ""}${value}% vs previous ${days} days</span>`;
}

type Stats = ReturnType<typeof statsForRange>;

/** The same open failures the menu badge counts: in the same window, and
 * without the ones someone dismissed or a later review resolved. */
function openFailures(repo: string | undefined) {
  return withinCosts(() =>
    listActivity(
      {
        state: "failed",
        sinceIso: openFailureWindow().sinceIso,
        repo,
      },
      5,
      0,
    ),
  ).items.flatMap((row) => (row.job ? [{ ...row.job, key: row.key }] : []));
}

/** Every review kind costs money, and so do knowledge builds, replies and
 * watch comments, so Spent sums all of them. */
function spendTotals(data: Stats) {
  return [...data.byKind, ...(data.aiByKind ?? [])].reduce(
    (sum, row) => ({
      cost: sum.cost + row.cost,
      knownCount: sum.knownCount + row.knownCount,
      unknownCount: sum.unknownCount + row.unknownCount,
      byokUsd: sum.byokUsd + row.byokUsd,
      byokKnownCount: sum.byokKnownCount + row.byokKnownCount,
      byokUnknownCount: sum.byokUnknownCount + row.byokUnknownCount,
    }),
    {
      cost: 0,
      knownCount: 0,
      unknownCount: 0,
      byokUsd: 0,
      byokKnownCount: 0,
      byokUnknownCount: 0,
    },
  );
}

function kind(data: Stats, name: Stats["byKind"][number]["kind"]) {
  return data.byKind.find((row) => row.kind === name)!;
}

function aiKind(data: Stats, name: "knowledge" | "reply" | "watch") {
  return data.aiByKind?.find((row) => row.kind === name);
}

function kindTable(data: Stats): string {
  const kindRows: [string, string, string][] = [
    ...(data.setupRuns === undefined
      ? []
      : [
          [
            "init / sync",
            String(data.setupRuns),
            formatCostCell(aiKind(data, "knowledge")!),
          ] as [string, string, string],
          [
            "Replies to comments",
            String(aiKind(data, "reply")?.runs ?? 0),
            formatCostCell(aiKind(data, "reply")!),
          ] as [string, string, string],
          [
            "Watch comments",
            String(aiKind(data, "watch")?.runs ?? 0),
            formatCostCell(aiKind(data, "watch")!),
          ] as [string, string, string],
        ]),
    [
      "Pull request reviews",
      String(kind(data, "posted").runs),
      formatCostCell(kind(data, "posted")),
    ],
    [
      "Not posted reviews",
      String(kind(data, "not_posted").runs),
      formatCostCell(kind(data, "not_posted")),
    ],
    [
      "Failed review attempts",
      String(kind(data, "failed").runs),
      formatCostCell(kind(data, "failed")),
    ],
    [
      "Stopped reviews",
      String(kind(data, "canceled").runs),
      formatCostCell(kind(data, "canceled")),
    ],
    ...(kind(data, "running").runs > 0
      ? [
          [
            "Running now",
            String(kind(data, "running").runs),
            formatCostCell(kind(data, "running")),
          ] as [string, string, string],
        ]
      : []),
    [
      "Push reviews",
      String(kind(data, "push").runs),
      formatCostCell(kind(data, "push")),
    ],
    [
      "Remote reviews from the CLI",
      String(kind(data, "cli").runs),
      formatCostCell(kind(data, "cli")),
    ],
    [
      "Local and pull request reviews from the CLI",
      String(kind(data, "local").runs),
      formatCostCell(kind(data, "local")),
    ],
  ];
  return dsTable({
    id: "u-kind",
    columns: [
      { label: "Kind" },
      { label: "Runs", right: true },
      { label: "Cost", right: true },
    ],
    rows: kindRows.map(([label, runs, cost]) => ({
      cells: [
        text(label),
        `<span class="num">${runs}</span>`,
        `<span class="num">${cost}</span>`,
      ],
    })),
  });
}

function repoName(repo: string): string {
  const known = getRepo(repo);
  if (known?.active === 1) return dsTitleCell(text(repo), `/repos/${repo}`);
  return dsTitleCell(
    text(repo),
    undefined,
    known ? "Removed" : "Not on the dashboard",
  );
}

function repoTable(data: Stats): string {
  return data.byRepo.length === 0
    ? dsEmpty({
        title: "No usage yet",
        lead: "Cost and findings show up after reviews run.",
        icon: "inbox",
      })
    : dsTable({
        id: "u-repo",
        columns: [
          { label: "Repository" },
          { label: "Pull requests", right: true },
          { label: "Findings", right: true },
          { label: "Per pull request", right: true },
          { label: "Tokens", right: true },
          { label: "Average review", right: true },
          { label: "Cost", right: true },
        ],
        rows: data.byRepo.map((row) => ({
          href:
            getRepo(row.repo)?.active === 1 ? `/repos/${row.repo}` : undefined,
          cells: [
            repoName(row.repo),
            `<span class="num">${row.pullRequests}</span>`,
            `<span class="num">${row.findings}</span>`,
            `<span class="num">${
              row.pullRequests
                ? (row.findings / row.pullRequests).toFixed(1)
                : "0"
            }</span>`,
            `<span class="num">${count(row.tokensIn + row.tokensOut)}</span>`,
            `<span class="num">${duration(row.avgDurationMs)}</span>`,
            `<span class="num">${formatCostCell(row)}</span>`,
          ],
        })),
      });
}

function perReview(row: Stats["byModel"][number]): string {
  return row.knownCount
    ? `${money(row.cost / row.knownCount)} per review`
    : row.unknownCount
      ? "unknown per review"
      : `${money(0)} per review`;
}

function modelTable(data: Stats): string {
  return data.byModel.length === 0
    ? dsEmpty({
        title: "No models yet",
        lead: "Each review records the model that wrote it.",
        icon: "inbox",
      })
    : dsTable({
        id: "u-model",
        columns: [
          { label: "Model" },
          { label: "Reviews", right: true },
          { label: "Tokens", right: true },
          { label: "Cost", right: true },
        ],
        rows: data.byModel.map((row) => ({
          cells: [
            dsTitleCell(
              `<code>${text(row.model)}</code>`,
              undefined,
              text(
                `${duration(row.avgDurationMs)} average · ${perReview(row)}`,
              ),
            ),
            `<span class="num">${row.reviews}</span>`,
            `<span class="num">${count(row.tokensIn)} in<span class="sub">${count(row.tokensOut)} out</span></span>`,
            `<span class="num">${formatCostCell(row)}<span class="sub">${text(perReview(row))}</span></span>`,
          ],
        })),
      });
}

function remoteTokenTable(data: Stats): string {
  return (data.byRemoteToken ?? []).length === 0
    ? dsEmpty({
        title: "No remote reviews yet",
        leadHtml: `Usage from <a href="/settings/remote">CLI tokens</a> appears here.`,
        icon: "inbox",
      })
    : dsTable({
        id: "u-tok",
        columns: [
          { label: "Token" },
          { label: "Reviews", right: true },
          { label: "Findings", right: true },
          { label: "Cost", right: true },
        ],
        rows: (data.byRemoteToken ?? []).map((row) => ({
          cells: [
            text(row.tokenName),
            `<span class="num">${row.reviews}</span>`,
            `<span class="num">${row.findings}</span>`,
            `<span class="num">${formatCostCell(row)}</span>`,
          ],
        })),
      });
}

function severityTable(
  query: UsageQuery,
  data: Stats,
  totalFindings: number,
): string {
  return data.bySeverity.length === 0
    ? dsEmpty({
        title: "No findings yet",
        lead: "Severity shows how much of the noise matters.",
        icon: "inbox",
      })
    : dsTable({
        id: "u-sev",
        columns: [
          { label: "Severity" },
          { label: "Findings", right: true },
          { label: "Share", right: true },
          { label: "Posted", right: true },
          { label: "Raised again", right: true },
        ],
        rows: data.bySeverity.map((row) => {
          const href = findingsHref(query.repo, {
            severity: row.severity,
            state: "all",
            days: data.days,
            author: query.author,
          });
          return {
            cells: [
              `<a href="${escapeHtml(href)}">${dsSeverity(row.severity, severityName(row.severity))}</a>`,
              `<a class="num" href="${escapeHtml(href)}">${row.findings}</a>`,
              `<span class="num">${
                totalFindings
                  ? Math.round((row.findings / totalFindings) * 100)
                  : 0
              }%</span>`,
              `<span class="num">${row.posted}</span>`,
              `<span class="num">${row.repeats}</span>`,
            ],
          };
        }),
      });
}

/** An ISO day as the page words it: Nov 23. */
function dayLabel(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** The Cost per day card: the line that names the busiest day, then the
 * chart and the list of days with a cost. */
function perDaySection(data: Stats): { lead: string; body: string } {
  const busiest = data.byDay.reduce(
    (best, row) => (row.cost > best.cost ? row : best),
    {
      day: "",
      cost: 0,
      reviews: 0,
      findings: 0,
      knownCount: 0,
      unknownCount: 0,
      byokUsd: 0,
      byokKnownCount: 0,
      byokUnknownCount: 0,
    },
  );
  const maxCost = Math.max(...data.byDay.map((row) => row.cost), 0);
  const perDay =
    data.byDay.length === 0
      ? ""
      : `<div class="bars${data.byDay.length > 45 ? " dense" : ""}" role="img" style="--n:${data.byDay.length}" aria-label="${escapeHtml(
          `Cost per day, ${dayLabel(data.byDay[0]!.day)} to ${dayLabel(data.byDay[data.byDay.length - 1]!.day)}`,
        )}">${data.byDay
          .map(
            (row) =>
              `<i style="height:${
                maxCost > 0 ? Math.round((row.cost / maxCost) * 100) : 0
              }%" title="${escapeHtml(
                `${dayLabel(row.day)} ${formatCostTotal(row)} over ${plural(row.reviews, "review")}`,
              )}"></i>`,
          )
          .join("")}</div><div class="bars-axis"><span>${text(
          dayLabel(data.byDay[0]!.day),
        )}</span><span>${text(
          dayLabel(data.byDay[Math.floor((data.byDay.length - 1) / 2)]!.day),
        )}</span><span>${text(dayLabel(data.byDay[data.byDay.length - 1]!.day))}</span></div>`;
  const costDays = data.byDay.filter(
    (row) => row.cost > 0 || row.unknownCount > 0,
  );
  const dayList = costDays.length
    ? `<details class="plain"><summary>${icon("chevron-right")}Days with a cost (${costDays.length})</summary><ul class="day-list">${[
        ...costDays,
      ]
        .reverse()
        .map(
          (row) =>
            `<li><span>${text(dayLabel(row.day))}</span><span class="num">${formatCostTotal(row)}</span></li>`,
        )
        .join("")}</ul></details>`
    : "";
  return {
    lead:
      busiest.cost > 0 || busiest.unknownCount > 0
        ? `Busiest day was ${dayLabel(busiest.day)} at ${formatCostTotal(busiest)}. Days without a job show no bar.`
        : "No spend in this range",
    body: `${perDay}${dayList}`,
  };
}

/** Worth a look, and the empty block the page script puts back once the
 * last failure is dismissed. */
function worthALook(failed: ReturnType<typeof openFailures>) {
  const emptyLooks = dsEmpty({
    title: "Nothing stands out",
    lead: "Failed jobs will be listed here.",
    icon: "circle-check",
  });
  const looks =
    failed.length === 0
      ? emptyLooks
      : dsList(
          failed.map((job) => ({
            attrs: `data-worth-id="${text(job.id)}"`,
            title: `<b>${text(job.repo)}</b>: ${text(job.type)} failed`,
            sub: job.error ? text(job.error) : undefined,
            end: `<a class="btn sm" href="/activity/${text(job.id)}">See why</a>${
              allows("review.run")
                ? `<button type="button" class="btn sm" data-dismiss-worth="${text(
                    job.key,
                  )}">Dismiss</button>`
                : ""
            }`,
          })),
        );
  return { emptyLooks, looks };
}

/** The line under the title, and the hints under Reviews and Spent. */
function summaryLines(
  query: UsageQuery,
  data: Stats,
  spentNote: ReturnType<typeof costTotalParts>["note"],
) {
  // The day the range starts on, for links to lists that filter by day.
  const fromDay = data.since.slice(0, 10);
  const lead = [
    `Last ${data.days} days`,
    query.repo ? query.repo : "",
    query.author ? `pull requests by ${query.author}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const failedHref = `/activity?${new URLSearchParams({
    ...(query.repo ? { repo: query.repo } : {}),
    status: "failed",
    settled: "1",
    kind: "review",
    from: fromDay,
  }).toString()}`;
  const reviewsSub = [
    plural(data.totals.pullRequests, "pull request"),
    // Every failed attempt of the range, dismissed ones too. Activity has no
    // author filter, so with one set the figure stays text.
    data.totals.failed > 0
      ? query.author
        ? plural(data.totals.failed, "failed attempt")
        : `<a href="${escapeHtml(failedHref)}">${plural(data.totals.failed, "failed attempt")}</a>`
      : "",
    data.totals.notPosted > 0 ? `${data.totals.notPosted} not posted` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const spentSub = [
    spentNote ? text(spentNote) : "",
    `${plural(count(data.totals.tokensIn + data.totals.tokensOut), "token")} · ${count(
      data.totals.tokensIn,
    )} in and ${count(data.totals.tokensOut)} out`,
    change(data.change.cost, data.days, "up"),
  ]
    .filter(Boolean)
    .join(" · ");
  return { lead, reviewsSub, spentSub };
}

/** The title, the line under it and the period switch. */
function usageHead(query: UsageQuery, lead: string): string {
  return dsHead({
    title: "Usage",
    lead,
    actions: dsSeg(
      "Period",
      (["7d", "30d", "90d"] as const).map((value) => ({
        label: `${value.slice(0, -1)} days`,
        href: usageHref(query, { range: value }),
        on: value === query.range,
      })),
    ),
  });
}

/** The filters, then Spent, Reviews, Findings and Avg. review. */
function usageTotals(
  query: UsageQuery,
  data: Stats,
  figures: {
    totalFindings: number;
    spent: string;
    summary: ReturnType<typeof summaryLines>;
  },
): string {
  const { reviewsSub, spentSub } = figures.summary;
  return `${usageFilters(query, data.choices)}${dsStats([
    dsStat({
      label: "Spent",
      value: figures.spent,
      sub: spentSub,
      icon: "coins",
    }),
    dsStat({
      label: "Reviews",
      value: String(data.totals.completed),
      sub: reviewsSub,
      icon: "git-pull-request",
    }),
    dsStat({
      label: "Findings",
      // Counted the way the Findings list counts, so the number opens a
      // list with exactly that many findings.
      value: String(figures.totalFindings),
      sub: change(data.change.findings, data.days, "none") || undefined,
      icon: "flag",
      href: findingsHref(query.repo, {
        state: "all",
        days: data.days,
        author: query.author,
      }),
    }),
    dsStat({
      label: "Avg. review",
      value: duration(data.totals.avgDurationMs),
      icon: "timer",
    }),
  ])}`;
}

/** Every card under the figures, in page order. */
function usageCards(
  data: Stats,
  parts: {
    byKind: string;
    byRepo: string;
    byModel: string;
    byRemoteToken: string;
    bySeverity: string;
    perDay: ReturnType<typeof perDaySection>;
    looks: string;
  },
): string {
  return `${dsCard({
    title: "Cost per day",
    lead: parts.perDay.lead,
    body: parts.perDay.body,
  })}<div class="grid-2 usage-pair">${dsCard({
    title: "By model",
    body: parts.byModel,
    flush: true,
  })}${dsCard({
    title: "Findings by severity",
    body: parts.bySeverity,
    flush: true,
  })}</div>${dsCard({ title: "By kind", body: parts.byKind, flush: true })}${dsCard(
    {
      title: "By repository",
      body: parts.byRepo,
      flush: true,
    },
  )}${dsCard({
    title: "By remote token",
    lead: "Reviews run with co-maintainer review --remote.",
    body: parts.byRemoteToken,
    flush: true,
  })}${dsCard({
    title: "Worth a look",
    lead: `Failures of the last ${data.days} days that nobody dismissed.`,
    body: parts.looks,
    flush: true,
    id: "worth-a-look",
  })}`;
}

/** Submits a filter on change, and dismisses a failure in Worth a look. */
function usageScript(emptyLooks: string): string {
  return `<script>
document.querySelectorAll("[data-autosubmit]").forEach(function(select) {
  select.addEventListener("change", function() {
    select.form.submit();
  });
});
(function() {
  // Dismissing here is the same dismiss the Activity list does, so the
  // failure leaves the menu badge and the failed list too.
  var emptyHtml = ${scriptJson(emptyLooks)};
  document.addEventListener("click", async function(event) {
    var button = event.target.closest("[data-dismiss-worth]");
    if (!button) return;
    var key = button.getAttribute("data-dismiss-worth");
    if (!key) return;
    button.disabled = true;
    try {
      var response = await fetch("/api/activity/dismiss", {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "co-maintainer" },
        body: JSON.stringify({ keys: [key] })
      });
      if (!response.ok) throw new Error(String(response.status));
    } catch (_) {
      button.disabled = false;
      return;
    }
    var item = button.closest("[data-worth-id]");
    if (item) item.remove();
    if (!document.querySelector("[data-worth-id]")) {
      document.querySelector("#worth-a-look .card-body").innerHTML = emptyHtml;
    }
  });
})();
</script>`;
}

function usagePage(
  username: string,
  query: UsageQuery,
  data: Stats,
  parts: {
    totalFindings: number;
    spent: string;
    byKind: string;
    byRepo: string;
    byModel: string;
    byRemoteToken: string;
    bySeverity: string;
    perDay: ReturnType<typeof perDaySection>;
    worth: ReturnType<typeof worthALook>;
    summary: ReturnType<typeof summaryLines>;
  },
): Response {
  const { emptyLooks, looks } = parts.worth;
  return html(
    layout({
      title: "Usage · co-maintainer",
      username,
      active: "/usage",
      body: `${dsPage(
        `${usageHead(query, parts.summary.lead)}${usageTotals(query, data, parts)}${usageCards(data, { ...parts, looks })}`,
      )}
${usageScript(emptyLooks)}`,
    }),
  );
}

export function renderAnalytics(
  username: string,
  query: UsageQuery,
  data: Stats,
): Response {
  const failed = openFailures(query.repo);
  const spentParts = costTotalParts(spendTotals(data));
  const byKind = kindTable(data);
  const totalFindings = data.bySeverity.reduce(
    (sum, row) => sum + row.findings,
    0,
  );
  return usagePage(username, query, data, {
    totalFindings,
    spent: spentParts.value,
    byKind,
    byRepo: repoTable(data),
    byModel: modelTable(data),
    byRemoteToken: remoteTokenTable(data),
    bySeverity: severityTable(query, data, totalFindings),
    perDay: perDaySection(data),
    worth: worthALook(failed),
    summary: summaryLines(query, data, spentParts.note),
  });
}
