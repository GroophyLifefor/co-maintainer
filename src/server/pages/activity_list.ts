import { allows } from "../allows.ts";
/** The Activity page: what runs now, every job and review that ran, and
 * what was skipped. A review is one row, the job that ran it and the result
 * it wrote together. */
import { escapeHtml, html, layout, plural, text, when } from "./layout.ts";
import { formatCost } from "./cost.ts";
import { seesAnyCost, seesCost } from "../../util/repo_scope.ts";
import { icon, shortcutsBar } from "./ui.ts";
import {
  dsBadge,
  dsCard,
  dsEmpty,
  dsHead,
  dsNotice,
  dsPage,
  dsSelect,
  dsSeg,
  dsTable,
} from "./ds.ts";
import { readConfig } from "../../config.ts";
import {
  failureExplanation,
  isWaitingForRequest,
  jobStatus,
  liveCard,
  parseJobArgs,
  reviewResultHref,
} from "./activity.ts";
import {
  ACTIVITY_KINDS,
  cancelReasonText,
  jobDetailText,
  jobKindText,
  reasonText,
} from "./activity_words.ts";
import {
  type ActivityQuery,
  activityHref,
  isFiltered,
} from "./activity_query.ts";
import type {
  activityFeed,
  runningJobs,
  skippedDeliveries,
} from "../../services/dashboard.ts";
import type { ActivityRow } from "../../store/activity.ts";
import {
  type RetryTarget,
  retryTarget,
} from "../../services/activity_actions.ts";
import type { DeliveryRow, JobRow, ReviewRow } from "../../store/rows.ts";
import { listQueuedInits } from "../../store/jobs.ts";
import { canList } from "../../util/repo_scope.ts";

/** The label of a review row whose job row is gone. */
function reviewKindText(review: ReviewRow): string {
  if (review.kind === "push") return jobKindText({ type: "push_review" });
  if (review.kind === "remote") return jobKindText({ type: "remote_review" });
  if (review.kind === "local") return jobKindText({ type: "review_local" });
  if (review.kind === "cli_pr") return jobKindText({ type: "review_cli" });
  return jobKindText({ type: "review" });
}

/** The first line of an error, short enough for a table cell. */
function shortError(error: string | null | undefined): string {
  const line = (error ?? "")
    .split("\n")[0]!
    .replace(/^Error:\s*/, "")
    .trim();
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/** Why a row failed, in a sentence. */
export function failedReason(row: ActivityRow): string {
  const error = row.job?.error ?? null;
  return (
    failureExplanation(error) ||
    shortError(error) ||
    (row.review?.status === "access_denied"
      ? "GitHub denied access to the pull request."
      : "The review failed.")
  );
}

function resultCell(row: ActivityRow): string {
  const { job, review } = row;
  if (row.state === "running") {
    return `<span class="muted">${job?.status === "queued" ? "Waiting for a worker" : "In progress"}</span>`;
  }
  if (row.state === "failed") {
    return `<span class="t"><span class="danger-text">${text(failedReason(row))}</span></span>`;
  }
  if (row.state === "canceled") {
    return `<span class="muted">${text(cancelReasonText(job?.cancel_reason))}</span>`;
  }
  if (review) {
    if (review.status === "not_posted") return dsBadge("warn", "Not posted");
    return `<a href="${escapeHtml(reviewResultHref(review))}">${text(
      plural(review.findings_count, "finding"),
    )}</a>`;
  }
  if (job) {
    const detail = jobDetailText(job);
    if (detail) return `<span class="muted">${text(detail)}</span>`;
    const produced = parseJobArgs(job).produced as
      | { label?: unknown }
      | undefined;
    if (produced && typeof produced.label === "string") {
      return `<span class="muted">${text(produced.label)}</span>`;
    }
  }
  return "";
}

function statusCell(row: ActivityRow): string {
  if (row.job) {
    if (row.state === "skipped") return dsBadge("", "Skipped");
    if (row.state === "failed" && row.job.status !== "failed") {
      return dsBadge("danger", "Failed");
    }
    return jobStatus(row.job);
  }
  if (row.state === "failed") return dsBadge("danger", "Failed");
  if (row.state === "canceled") return dsBadge("warn", "Canceled");
  return dsBadge("ok", "Done");
}

function subjectCell(row: ActivityRow): string {
  const repo = row.job?.repo ?? row.review?.repo ?? "";
  const pr = row.job?.pr_number ?? row.review?.pr_number ?? null;
  const repoLink = `<a class="nowrap" href="/repos/${text(repo)}">${text(repo)}</a>`;
  if (!pr) return `<span class="t">${repoLink}</span>`;
  return `<span class="t">${repoLink}<span class="sub"><a href="/repos/${text(repo)}/pulls/${pr}">#${pr}</a>${
    row.title ? ` ${text(row.title)}` : ""
  }</span></span>`;
}

/** The request a Retry button sends, the same one the job page sends. A
 * review asked to read the whole pull request is retried the same way. */
function retryRequest(target: RetryTarget): {
  url: string;
  body: Record<string, string>;
  /** The body of "Retry with <configured model>": no model, same scope. */
  newModelBody: Record<string, string>;
} {
  if (target.kind === "sync") {
    return {
      url: `/api/repos/${target.repo}/remake`,
      body: {},
      newModelBody: {},
    };
  }
  const scope: Record<string, string> = target.full
    ? { scope: "whole-pr" }
    : {};
  return {
    url: `/api/repos/${target.repo}/pulls/${target.pr}/review`,
    body: { ...(target.model ? { model: target.model } : {}), ...scope },
    newModelBody: scope,
  };
}

/** A failed row nobody dismissed and no later review resolved. */
function isOpenFailure(row: ActivityRow): boolean {
  return (
    row.state === "failed" &&
    !(row.job?.seen_at ?? row.review?.seen_at) &&
    !(row.job?.resolved_by ?? row.review?.resolved_by)
  );
}

/** What a failure became: dismissed, or resolved by a later review. */
function settledMark(row: ActivityRow): string {
  if (row.state !== "failed") return "";
  if (row.job?.resolved_by ?? row.review?.resolved_by) {
    return ` ${dsBadge("ok", "Resolved by a later review")}`;
  }
  if (row.job?.seen_at ?? row.review?.seen_at) {
    return ` ${dsBadge("", "Dismissed")}`;
  }
  return "";
}

function activityRow(
  row: ActivityRow,
  warning: string | undefined,
  configured: string | undefined,
): { cells: string[]; href: string; attrs: string } {
  const { job, review } = row;
  // Every row opens its log. A review whose job row is gone has no log left,
  // so it opens its result.
  const href = job
    ? `/activity/${job.id}`
    : review
      ? reviewResultHref(review)
      : "/activity";
  const label = job ? jobKindText(job) : review ? reviewKindText(review) : "";
  const resolved = Boolean(row.job?.resolved_by ?? row.review?.resolved_by);
  const target = resolved ? undefined : retryTarget(job, review);
  const open = isOpenFailure(row);
  // Retry asks the permission of the request it sends, Dismiss the one of the
  // failures list, which spans repositories.
  const retry =
    target &&
    allows(target.kind === "sync" ? "repo.sync" : "review.run", target.repo)
      ? retryRequest(target)
      : undefined;
  const dismiss = allows("review.run");
  // A review that failed on a model the setting no longer names also offers
  // the configured one, the same as its own page. The plain Retry keeps the
  // failed model, and its title says which.
  const failedModel = target?.kind === "review" ? target.model : undefined;
  const newModel =
    failedModel && configured && configured !== failedModel
      ? configured
      : undefined;
  const actions = [
    retry
      ? `<button class="btn sm" type="button" data-post="${escapeHtml(retry.url)}" data-body="${escapeHtml(
          JSON.stringify(retry.body),
        )}" data-next="here"${
          failedModel
            ? ` title="${escapeHtml(`Retry with ${failedModel}`)}"`
            : ""
        }>Retry</button>`
      : "",
    retry && newModel
      ? `<button class="btn sm" type="button" data-post="${escapeHtml(retry.url)}" data-body="${escapeHtml(
          JSON.stringify(retry.newModelBody),
        )}" data-next="here">Retry with ${text(newModel)}</button>`
      : "",
    open && dismiss
      ? `<button class="btn sm" type="button" data-post="/api/activity/dismiss" data-body="${escapeHtml(
          JSON.stringify({ keys: [row.key] }),
        )}" data-next="here">Dismiss</button>`
      : "",
  ].join("");
  return {
    href,
    attrs: `data-key="${escapeHtml(row.key)}"${open ? ` data-dismiss="1"` : ""}${
      retry ? ` data-retry="1"` : ""
    }`,
    cells: [
      `<input type="checkbox" data-select aria-label="${escapeHtml(`Select ${label}`)}">`,
      `<span class="t"><a href="${escapeHtml(href)}"><span class="nowrap">${text(label)}</span></a></span>`,
      subjectCell(row),
      `${resultCell(row)}${settledMark(row)}`,
      ...(seesAnyCost()
        ? [review && seesCost(review.repo) ? formatCost(review) : ""]
        : []),
      `<span class="nowrap muted">${when(row.at)}</span>`,
      `${statusCell(row)}${
        warning
          ? ` <span class="warn-mark" role="img" aria-label="${escapeHtml(
              `Finished with a problem: ${warning}`,
            )}" title="${escapeHtml(`Finished with a problem: ${warning}`)}">${icon("triangle-alert")}</span>`
          : ""
      }`,
      `<div class="row-acts">${actions}</div>`,
    ],
  };
}

function pager(feed: ReturnType<typeof activityFeed>, query: ActivityQuery) {
  const start = (feed.page - 1) * feed.per + 1;
  const end = Math.min(feed.page * feed.per, feed.total);
  return `<span>${
    feed.total === 0 ? "0 of 0" : `${start}-${end} of ${feed.total}`
  }</span><div class="pager">${
    feed.page > 1
      ? `<a class="btn sm" href="${escapeHtml(activityHref(query, { page: feed.page - 1 }))}">Previous</a>`
      : `<button class="btn sm" type="button" disabled>Previous</button>`
  }${
    end < feed.total
      ? `<a class="btn sm" href="${escapeHtml(activityHref(query, { page: feed.page + 1 }))}">Next</a>`
      : `<button class="btn sm" type="button" disabled>Next</button>`
  }</div>`;
}

/** What GitHub event a skipped row was, for a row with no pull request. */
const EVENT_WORDS: Record<string, string> = {
  pull_request: "Pull request",
  push: "Push",
  issue_comment: "Comment",
  issues: "Issue",
  pull_request_review: "Review",
  pull_request_review_comment: "Review comment",
  installation: "GitHub App installation",
  installation_repositories: "GitHub App repositories",
};

export type SkipGroup = { row: DeliveryRow; count: number };

/** The skipped list as it is shown: the same skip repeated within one
 * minute is one row with a count, the bot's own comments are left out
 * unless asked for, and an ignored event that gave no reason is noise, not
 * a skip. Rows come newest first. */
export function skipGroups(
  rows: DeliveryRow[],
  options: { own?: boolean } = {},
): { groups: SkipGroup[]; ownHidden: number } {
  const groups: SkipGroup[] = [];
  let ownHidden = 0;
  for (const row of rows) {
    if (row.outcome === "ignored" && !row.reason) continue;
    if (row.reason === "own-comment" && !options.own) {
      ownHidden++;
      continue;
    }
    const last = groups[groups.length - 1]?.row;
    if (
      last &&
      last.repo === row.repo &&
      last.pr_number === row.pr_number &&
      last.reason === row.reason &&
      last.outcome === row.outcome &&
      last.event === row.event &&
      last.received_at.slice(0, 16) === row.received_at.slice(0, 16)
    ) {
      groups[groups.length - 1]!.count++;
      continue;
    }
    groups.push({ row, count: 1 });
  }
  return { groups, ownHidden };
}

function skipSubject(row: DeliveryRow): string {
  const event = EVENT_WORDS[row.event] ?? row.event.replace(/_/g, " ");
  if (!row.repo) {
    const why = row.event.startsWith("installation")
      ? "about the whole installation, not one repository"
      : "GitHub sent no repository with it";
    return `<span class="t"><span>${text(event)}</span><span class="sub">${text(`No repository: ${why}`)}</span></span>`;
  }
  const repoLink = `<a class="nowrap" href="/repos/${text(row.repo)}">${text(row.repo)}</a>`;
  return row.pr_number
    ? `<span class="t">${repoLink}<span class="sub"><a href="/repos/${text(row.repo)}/pulls/${row.pr_number}">#${row.pr_number}</a></span></span>`
    : `<span class="t">${repoLink}<span class="sub">${text(event)}</span></span>`;
}

function skippedCard(
  skipped: ReturnType<typeof skippedDeliveries>,
  query: ActivityQuery,
): string {
  const { groups, ownHidden } = skipGroups(skipped, { own: query.own });
  const rows = groups.slice(0, 20).map(({ row, count }) => {
    const label = `${row.repo ?? ""}${row.pr_number ? ` #${row.pr_number}` : ""}`;
    // A pull request waiting for a request is one click from a review, and
    // the person on the dashboard is already allowed to ask.
    const action =
      row.repo &&
      row.pr_number &&
      isWaitingForRequest(row.reason) &&
      allows("review.run", row.repo)
        ? `<button class="btn sm" type="button" data-post="/api/repos/${text(row.repo)}/pulls/${row.pr_number}/review" aria-label="Review ${text(label)} now">Review now</button>`
        : "";
    const times = count > 1 ? dsBadge("", `${count} times`) : "";
    return {
      cells: [
        skipSubject(row),
        `<span class="stack">${text(reasonText(row.reason, row.outcome))}${times}</span>`,
        `<span class="nowrap muted">${when(row.received_at)}</span>`,
        `<div class="row-acts">${action}</div>`,
      ],
    };
  });
  const ownToggle =
    ownHidden > 0 || query.own
      ? `<a class="btn sm" href="${escapeHtml(
          activityHref(query, { own: query.own ? undefined : 1 }),
        )}">${
          query.own ? "Hide own comments" : `Show own comments (${ownHidden})`
        }</a>`
      : "";
  return dsCard({
    title: "Pull requests we skipped",
    lead: "Why nothing happened on a pull request. Repeated skips of the same pull request are counted, not listed again.",
    actions: ownToggle,
    flush: true,
    body: rows.length
      ? dsTable({
          id: "skips",
          columns: [
            { label: "What" },
            { label: "Reason" },
            { label: "When" },
            { label: "Actions", action: true },
          ],
          rows,
        })
      : dsEmpty({
          title: "No skips recorded",
          lead: ownHidden
            ? "Only the bot's own comments were skipped. They are hidden."
            : "Skipped pull request deliveries appear here.",
          icon: "circle-check",
        }),
  });
}

/** Inits waiting for their turn, first to start on top. A card each would
 * bury the page when a whole organisation is added, so they are one table. */
function queuedSetupsCard(queued: (JobRow & { position: number })[]): string {
  return dsCard({
    title: "Queued setups",
    lead: "Repositories waiting to be set up, in the order they start. The most active go first, and reviews go ahead of all of them.",
    flush: true,
    body: dsTable({
      id: "queued-setups",
      columns: [
        { label: "Position" },
        { label: "Repository" },
        { label: "Queued" },
        { label: "Actions", action: true },
      ],
      rows: queued.map((job) => ({
        href: `/activity/${job.id}`,
        cells: [
          String(job.position),
          `<span class="t"><a href="/activity/${text(job.id)}">${text(job.repo)}</a></span>`,
          `<span class="nowrap muted">${when(job.created_at)}</span>`,
          allows("review.run", job.repo)
            ? `<div class="row-acts"><button class="btn sm" type="button" data-cancel="${text(job.id)}">Cancel</button></div>`
            : "",
        ],
      })),
    }),
  });
}

const STATUS_LABELS: Record<string, string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  canceled: "Canceled",
  skipped: "Skipped",
};

/** The search box, the status segments, the kind, repository, PR and date
 * fields, and one chip per active value that takes it off again. */
function filtersBlock(query: ActivityQuery, repos: string[]): string {
  const status = dsSeg("Status", [
    {
      label: "All",
      href: activityHref(query, { status: undefined }),
      on: !query.status,
    },
    ...Object.entries(STATUS_LABELS).map(([value, label]) => ({
      label,
      href: activityHref(query, { status: value }),
      on: query.status === value,
    })),
  ]);
  const choices = [...new Set([...repos, ...(query.repo ? [query.repo] : [])])];
  const active: { label: string; drop: keyof ActivityQuery }[] = [];
  if (query.repo) active.push({ label: query.repo, drop: "repo" });
  if (query.pr) active.push({ label: `PR #${query.pr}`, drop: "pr" });
  if (query.from) active.push({ label: `From ${query.from}`, drop: "from" });
  if (query.to) active.push({ label: `To ${query.to}`, drop: "to" });
  if (query.q) active.push({ label: `Search: ${query.q}`, drop: "q" });
  const chips = active.length
    ? `<div class="filters">${active
        .map(
          (chip) =>
            `<a class="badge" href="${escapeHtml(
              activityHref(query, { [chip.drop]: undefined }),
            )}" aria-label="${escapeHtml(`Remove ${chip.label}`)}">${text(
              chip.label,
            )}${icon("x")}</a>`,
        )
        .join("")}</div>`
    : "";
  const hidden = query.status
    ? `<input type="hidden" name="status" value="${escapeHtml(query.status)}">`
    : "";
  return `<form class="filters" method="get" action="/activity" role="search" id="activity-filters">
    <label class="search"><span class="sr">Search repository, pull request title and error</span>${icon("search")}<input type="search" name="q" value="${escapeHtml(
      query.q ?? "",
    )}" placeholder="Search repository, title, error" autocomplete="off" data-kb-search></label>
    <div class="push">
      ${status}
      ${dsSelect({
        name: "kind",
        label: "Kind",
        value: query.kind ?? "",
        options: [
          { value: "", label: "Every kind" },
          ...ACTIVITY_KINDS.map((kind) => ({
            value: kind.id,
            label: kind.label,
          })),
        ],
      })}
      ${dsSelect({
        name: "repo",
        label: "Repository",
        value: query.repo ?? "",
        options: [
          { value: "", label: "All repositories" },
          ...choices.map((name) => ({ value: name, label: name })),
        ],
      })}
      <label class="sr" for="f-pr">Pull request number</label><input class="inp" id="f-pr" type="text" inputmode="numeric" name="pr" value="${
        query.pr ?? ""
      }" placeholder="PR" size="5">
      <label class="sr" for="f-from">From</label><input class="inp" id="f-from" type="date" name="from" value="${escapeHtml(query.from ?? "")}">
      <label class="sr" for="f-to">To</label><input class="inp" id="f-to" type="date" name="to" value="${escapeHtml(query.to ?? "")}">
      ${hidden}
      <button type="submit" class="btn">Filter</button>
    </div>
  </form>
  ${chips}`;
}

/** The running jobs as a card each, then the queued setups as one table. */
function liveCards(running: ReturnType<typeof runningJobs>): string {
  // The position is the one in the whole queue, a hidden repository's row is
  // only left out.
  const queuedInits = listQueuedInits()
    .map((job, index) => ({ ...job, position: index + 1 }))
    .filter((job) => canList(job.repo));
  const waiting = new Set(queuedInits.map((job) => job.id));
  const cards = running.filter((job) => !waiting.has(job.id)).map(liveCard);
  if (queuedInits.length) cards.push(queuedSetupsCard(queuedInits));
  return cards.length ? `<div class="cards">${cards.join("")}</div>` : "";
}

/** The table of jobs and reviews, or what to say when there are none. */
function recentList(
  feed: ReturnType<typeof activityFeed>,
  filtered: boolean,
  configured: string | undefined,
): string {
  return feed.items.length === 0
    ? filtered
      ? dsEmpty({
          title: "Nothing matches",
          lead: "No job or review fits this filter.",
          icon: "search-x",
          actions: `<a class="btn sm" href="/activity">Show all</a>`,
        })
      : dsEmpty({
          title: "Nothing yet",
          lead: "Jobs and reviews will show up here.",
          icon: "activity",
        })
    : dsTable({
        attrs: "data-kb-list",
        columns: [
          {
            label: "Select",
            check: true,
            headHtml: `<label class="sr" for="pick-all">Select every row on this page</label><input type="checkbox" id="pick-all" data-select-all>`,
          },
          { label: "What" },
          { label: "Repository" },
          { label: "Result" },
          ...(seesAnyCost() ? [{ label: "Cost", right: true }] : []),
          { label: "When" },
          { label: "Status" },
          { label: "Actions", action: true },
        ],
        rows: feed.items.map((row) =>
          activityRow(
            row,
            row.job ? feed.warnings[row.job.id] : undefined,
            configured,
          ),
        ),
      });
}

/** How many rows fit the filter, and the way back to all of them. */
function filterNotice(
  feed: ReturnType<typeof activityFeed>,
  query: ActivityQuery,
): string {
  if (!isFiltered(query)) return "";
  return dsNotice("info", {
    title: `Showing ${plural(
      feed.total,
      query.status === "failed" ? "failure" : "row",
    )} that ${feed.total === 1 ? "fits" : "fit"} this filter.`,
    icon: "info",
    actions: `<a class="btn sm" href="/activity">Show all</a>`,
  });
}

/** The failed list shows what still needs a look. Dismissed and resolved
 * failures stay in the history, one click away. */
function failedTools(
  feed: ReturnType<typeof activityFeed>,
  query: ActivityQuery,
): string {
  return query.status === "failed"
    ? `<div class="filters failed-tools">${
        query.settled
          ? `<a class="btn sm" href="${escapeHtml(
              activityHref(query, { settled: undefined }),
            )}">Hide dismissed and resolved</a>`
          : feed.settled > 0
            ? `<a class="btn sm" href="${escapeHtml(
                activityHref(query, { settled: 1 }),
              )}">Show dismissed and resolved (${feed.settled})</a>`
            : ""
      }${
        !query.settled && feed.total > 0 && allows("review.run")
          ? `<button class="btn sm" type="button" data-post="/api/activity/dismiss" data-body="${escapeHtml(
              JSON.stringify(
                query.repo ? { all: true, repo: query.repo } : { all: true },
              ),
            )}" data-next="here" data-confirm="${escapeHtml(
              `Dismiss ${plural(feed.total, "failure")}${query.repo ? ` of ${query.repo}` : ""}? They stay in the history.`,
            )}">Dismiss all</button>`
          : ""
      }</div>`
    : "";
}

/** The buttons that act on the selected rows. */
function bulkActions(
  feed: ReturnType<typeof activityFeed>,
  configured: string | undefined,
): string {
  return feed.items.length && allows("review.run")
    ? `<div class="bulk top" data-bulk role="group" aria-label="Actions on the selected rows">
        <span class="cnt" data-bulk-count role="status">None selected</span>
        <button class="btn sm" type="button" data-bulk-action="retry" disabled aria-label="Retry the selected rows" title="Each review retries with the model it failed with">Retry</button>${
          configured
            ? `
        <button class="btn sm" type="button" data-bulk-action="retry-default" disabled aria-label="${escapeHtml(`Retry the selected rows with ${configured}`)}">Retry with ${text(configured)}</button>`
            : ""
        }
        <button class="btn sm" type="button" data-bulk-action="dismiss" disabled aria-label="Dismiss the selected rows">Dismiss</button>
      </div>`
    : "";
}

/** The parts put together inside the dashboard's frame. */
function activityPage(parts: {
  username: string;
  live: string;
  recent: string;
  feed: ReturnType<typeof activityFeed>;
  skipped: ReturnType<typeof skippedDeliveries>;
  query: ActivityQuery;
  repos: string[];
  configured: string | undefined;
  stamp: string;
}): Response {
  const { username, live, recent, feed, skipped, query, repos, stamp } = parts;
  const notice = filterNotice(feed, query);
  const tools = failedTools(feed, query);
  const bulk = bulkActions(feed, parts.configured);
  return html(
    layout({
      title: "Activity · co-maintainer",
      username,
      active: "/activity",
      body: dsPage(
        `${dsHead({
          title: "Activity",
          lead: "What is running now and what happened recently. The list updates on its own.",
        })}${live}<div class="section-title"><h2>Recent</h2></div>${filtersBlock(query, repos)}${notice}${tools}${dsCard(
          {
            flush: true,
            body: `${bulk}${recent}`,
            foot: feed.items.length ? pager(feed, query) : undefined,
          },
        )}${skippedCard(skipped, query)}${feed.items.length ? shortcutsBar({ select: true }) : ""}`,
        `id="activity-root" data-stamp="${escapeHtml(stamp)}"`,
      ),
    }),
  );
}

export function renderActivity(
  username: string,
  running: ReturnType<typeof runningJobs>,
  feed: ReturnType<typeof activityFeed>,
  skipped: ReturnType<typeof skippedDeliveries>,
  query: ActivityQuery = { page: 1 },
  repos: string[] = [],
  /** The change stamp the page polls against, see `activityStamp`. */
  stamp = "",
): Response {
  const live = liveCards(running);
  const configured = readConfig().highModel || undefined;
  const recent = recentList(feed, isFiltered(query), configured);
  return activityPage({
    username,
    live,
    recent,
    feed,
    skipped,
    query,
    repos,
    configured,
    stamp,
  });
}
