/** The Findings lists: one per repository (a repository tab) and one across
 * every repository (the left menu). Filters live in the URL query, so a
 * filtered list is a link any count on the dashboard can open. */
import {
  FINDING_SOURCES,
  type FindingSource,
} from "../../store/finding_list.ts";
import { escapeHtml, html, layout, plural, text, when } from "./layout.ts";
import { icon, shortcutsBar } from "./ui.ts";
import {
  dsBadge,
  dsCard,
  dsEmpty,
  dsHead,
  dsPage,
  dsRepoHead,
  dsSelect,
  dsSeverity,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import {
  displayTitle,
  findingAnchor,
  locationLink,
  severityName,
} from "./finding_bits.ts";
import { SEVERITY_LEGEND } from "../../pr/review_copy.ts";
import { isBlocking, reviewBlockingFrom } from "../../review/blocking.ts";
import { readConfig } from "../../config.ts";
import type {
  FindingFilter,
  FindingListRow,
} from "../../store/finding_list.ts";

export const FINDINGS_PER_PAGE = 25;

/** What the URL asked for, each value checked. Anything that does not fit
 * is dropped, so a hand-edited link still shows a list. */
export type FindingQuery = {
  severity?: string;
  state: "open" | "closed" | "all";
  pr?: number;
  file?: string;
  q?: string;
  repo?: string;
  days?: number;
  /** The GitHub login that opened the pull request. */
  author?: string;
  /** Where the findings came from, see `FindingSource`. */
  source?: FindingSource;
  page: number;
};

export function parseFindingQuery(params: URLSearchParams): FindingQuery {
  const severity = params.get("severity") ?? "";
  const state = params.get("state");
  const pr = Number(params.get("pr") ?? "");
  const days = Number(params.get("days") ?? "");
  const page = Number(params.get("page") ?? 1);
  const trimmed = (name: string) => params.get(name)?.trim() || undefined;
  return {
    severity: SEVERITY_LEGEND.some((entry) => entry.level === severity)
      ? severity
      : undefined,
    state: state === "closed" || state === "all" ? state : "open",
    pr: Number.isSafeInteger(pr) && pr > 0 ? pr : undefined,
    file: trimmed("file"),
    q: trimmed("q"),
    repo: trimmed("repo"),
    days: [7, 30, 90].includes(days) ? days : undefined,
    author: trimmed("author")?.slice(0, 100),
    ...((FINDING_SOURCES as readonly string[]).includes(
      params.get("source") ?? "",
    )
      ? { source: params.get("source") as FindingSource }
      : {}),
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

/** What the review was about: the pull request, or the kind of review that
 * had none. */
function subjectLabel(row: FindingListRow): string {
  if (row.pr_number !== null) return `#${row.pr_number}`;
  if (row.review_kind === "push") return "Push";
  if (row.review_kind === "remote") return "Remote review";
  return "CLI review";
}

/** Close or Reopen, for review findings. An extension's finding is closed by
 * the extension itself. */
function findingAction(row: FindingListRow, source?: FindingSource): string {
  if (source === "extension") return "";
  if (row.state !== "closed") {
    return `<button type="button" class="btn sm" data-finding="${escapeHtml(row.id)}" data-finding-action="close">Close</button>`;
  }
  if (row.close_reason === "dismissed" || row.close_reason === "withdrawn") {
    return `<button type="button" class="btn sm" data-finding="${escapeHtml(row.id)}" data-finding-action="reopen">Reopen</button>`;
  }
  return "";
}

/** The store filter for a query. `repo` comes from the page for the
 * repository tab, from the query on the all-repositories list. */
export function findingFilter(
  query: FindingQuery,
  repo: string | undefined,
  daysAgoIso: (days: number) => string,
): FindingFilter {
  return {
    repo,
    severity: query.severity,
    state: query.state,
    pr: query.pr,
    file: query.file,
    q: query.q,
    sinceIso: query.days ? daysAgoIso(query.days) : undefined,
    author: query.author,
    source: query.source,
  };
}

/** The link to a findings list with some filters set, for the counts on
 * other pages. The state defaults to open, so a count of every finding
 * passes `state: "all"`. */
export function findingsHref(
  repo: string | undefined,
  filters: {
    severity?: string;
    state?: "open" | "closed" | "all";
    pr?: number;
    days?: number;
    author?: string;
  } = {},
): string {
  const params = new URLSearchParams();
  if (filters.severity) params.set("severity", filters.severity);
  if (filters.state && filters.state !== "open") {
    params.set("state", filters.state);
  }
  if (filters.pr) params.set("pr", String(filters.pr));
  if (filters.days) params.set("days", String(filters.days));
  if (filters.author) params.set("author", filters.author);
  const base = repo ? `/repos/${repo}/findings` : "/findings";
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

/** The same query with some values changed, as a link. The page goes back
 * to 1 unless it is the value being changed. */
function withQuery(
  base: string,
  query: FindingQuery,
  patch: Partial<Record<keyof FindingQuery, string | number | undefined>>,
): string {
  const values: Record<string, string | number | undefined> = {
    severity: query.severity,
    state: query.state === "open" ? undefined : query.state,
    pr: query.pr,
    file: query.file,
    q: query.q,
    repo: query.repo,
    days: query.days,
    author: query.author,
    source: query.source,
    page: undefined,
    ...patch,
  };
  if (values.state === "open") values.state = undefined;
  if (values.page === 1) values.page = undefined;
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(name, String(value));
  }
  const encoded = params.toString();
  return encoded ? `${base}?${encoded}` : base;
}

function blockingLabel(
  row: FindingListRow,
  config: ReturnType<typeof readConfig>,
): string {
  const mode = reviewBlockingFrom(
    config.repos?.[row.repo]?.reviewBlocking ?? config.reviewBlocking,
  );
  return isBlocking(mode, { severity: row.severity, text: row.title })
    ? dsBadge("danger", "Blocking")
    : `<span class="muted nowrap">Not blocking</span>`;
}

const CLOSE_REASON: Record<string, string> = {
  fixed: "Fixed",
  file_reverted: "File reverted",
  withdrawn: "Withdrawn",
  dismissed: "Dismissed",
};

/** Open, or Closed with the reason when it is known. */
function stateCell(row: FindingListRow): string {
  if (row.state !== "closed") return dsBadge("", "Open");
  const why = row.close_reason ? CLOSE_REASON[row.close_reason] : undefined;
  return `<span class="stack"><span>Closed</span>${
    why ? `<span class="hint">${text(why)}</span>` : ""
  }</span>`;
}

export function renderFindings(
  username: string,
  data: {
    /** Set on the repository tab, unset on the all-repositories list. */
    repo?: string;
    query: FindingQuery;
    items: FindingListRow[];
    total: number;
    /** The repositories to choose from on the all-repositories list. */
    repos: string[];
  },
): Response {
  const { query, repo } = data;
  const base = repo ? `/repos/${repo}/findings` : "/findings";
  const per = FINDINGS_PER_PAGE;
  const start = (query.page - 1) * per + 1;
  const end = Math.min(query.page * per, data.total);
  // The values a chip below the filters can take off again, one by one.
  const active: { label: string; drop: keyof FindingQuery }[] = [];
  if (query.pr) active.push({ label: `PR #${query.pr}`, drop: "pr" });
  if (query.days) {
    active.push({ label: `Last ${query.days} days`, drop: "days" });
  }
  if (query.author) {
    active.push({ label: `Author: ${query.author}`, drop: "author" });
  }
  const chips = active.length
    ? `<div class="filters">${active
        .map(
          (chip) =>
            `<a class="badge" href="${escapeHtml(
              withQuery(base, query, { [chip.drop]: undefined }),
            )}" aria-label="${escapeHtml(`Remove ${chip.label}`)}">${text(
              chip.label,
            )}${icon("x")}</a>`,
        )
        .join("")}</div>`
    : "";
  const hidden = (["days", "author"] as const)
    .map((name) =>
      query[name] === undefined
        ? ""
        : `<input type="hidden" name="${name}" value="${escapeHtml(String(query[name]))}">`,
    )
    .join("");
  const filters = `<form class="filters" method="get" action="${escapeHtml(base)}" role="search" id="findings-filters">
    <label class="search"><span class="sr">Search titles and text</span>${icon("search")}<input type="search" name="q" value="${escapeHtml(
      query.q ?? "",
    )}" placeholder="Search titles and text" autocomplete="off" data-kb-search></label>
    <div class="push">
      <label class="sr" for="f-file">File path contains</label><input class="inp" id="f-file" type="text" name="file" value="${escapeHtml(
        query.file ?? "",
      )}" placeholder="File" size="14">
      <label class="sr" for="f-pr">Pull request number</label><input class="inp" id="f-pr" type="text" inputmode="numeric" name="pr" value="${
        query.pr ?? ""
      }" placeholder="PR" size="5">
      ${dsSelect({
        name: "state",
        label: "State",
        value: query.state,
        options: [
          { value: "open", label: "Open" },
          { value: "closed", label: "Closed" },
          { value: "all", label: "Open and closed" },
        ],
      })}
      ${dsSelect({
        name: "severity",
        label: "Severity",
        value: query.severity ?? "",
        options: [
          { value: "", label: "All severities" },
          ...SEVERITY_LEGEND.map((entry) => ({
            value: entry.level,
            label: entry.name,
          })),
        ],
      })}
      ${
        repo
          ? ""
          : dsSelect({
              name: "repo",
              label: "Repository",
              value: query.repo ?? "",
              options: [
                { value: "", label: "All repositories" },
                ...data.repos.map((name) => ({ value: name, label: name })),
              ],
            })
      }
      ${dsSelect({
        name: "source",
        label: "Source",
        value: query.source ?? "",
        options: [
          { value: "", label: "All reviews" },
          { value: "pr", label: "Pull requests" },
          { value: "push", label: "Pushes" },
          { value: "remote", label: "Remote" },
          { value: "cli", label: "CLI" },
          { value: "extension", label: "Extensions" },
        ],
      })}
      ${hidden}
      <button type="submit" class="btn">Filter</button>
    </div>
  </form>
  ${chips}`;
  // Read once for the page, not once per row.
  const config = readConfig();
  // A finding with no pull request opens the review that found it: the
  // Pushes tab for a push, the job page for a remote or CLI review.
  const prHref = (row: FindingListRow) =>
    row.pr_number !== null
      ? `/repos/${row.repo}/pulls/${row.pr_number}`
      : row.review_kind === "push"
        ? `/repos/${row.repo}/pushes`
        : `/activity/${row.job_id}`;
  const filtered =
    Boolean(
      query.severity || query.pr || query.file || query.q || query.days,
    ) ||
    (!repo && Boolean(query.repo)) ||
    query.state !== "open";
  const table =
    data.items.length === 0
      ? dsEmpty({
          title: filtered ? "No findings match" : "No open findings",
          lead: filtered
            ? "Try another filter, or take one off."
            : "Findings of reviewed pull requests show up here.",
          icon: filtered ? "search-x" : "flag",
          actions: filtered
            ? `<a class="btn sm" href="${escapeHtml(base)}">Clear filters</a>`
            : "",
        })
      : dsTable({
          id: "findings",
          attrs: "data-kb-list",
          columns: [
            { label: "Severity" },
            { label: "Blocking" },
            { label: "State" },
            { label: "Finding" },
            { label: "Pull request" },
            { label: "Round", right: true },
            { label: "When" },
            { label: "Actions", action: true },
          ],
          rows: data.items.map((row) => {
            const target = `${prHref(row)}#${findingAnchor(row.id)}`;
            const where = locationLink(row.repo, row.head_sha, row);
            return {
              href: target,
              cells: [
                dsSeverity(row.severity, severityName(row.severity)),
                blockingLabel(row, config),
                stateCell(row),
                dsTitleCell(
                  text(displayTitle(row.title)),
                  target,
                  where || undefined,
                ),
                dsTitleCell(
                  text((repo ? "" : `${row.repo} `) + subjectLabel(row)),
                  prHref(row),
                  row.pr_title ? text(row.pr_title) : undefined,
                ),
                String(row.round),
                `<span class="nowrap muted">${when(row.reviewed_at)}</span>`,
                `<div class="row-acts">${findingAction(row, query.source)}</div>`,
              ],
            };
          }),
        });
  const pager = data.items.length
    ? `<span>${start}-${end} of ${data.total}</span><div class="pager">${
        query.page > 1
          ? `<a class="btn sm" href="${escapeHtml(
              withQuery(base, query, { page: query.page - 1 }),
            )}">Previous</a>`
          : `<button class="btn sm" type="button" disabled>Previous</button>`
      }${
        end < data.total
          ? `<a class="btn sm" href="${escapeHtml(
              withQuery(base, query, { page: query.page + 1 }),
            )}">Next</a>`
          : `<button class="btn sm" type="button" disabled>Next</button>`
      }</div>`
    : "";
  const lead = `${plural(data.total, "finding")}${
    query.severity ? ` · ${severityName(query.severity).toLowerCase()}` : ""
  } · ${query.state === "all" ? "open and closed" : query.state}`;
  const head = repo
    ? dsRepoHead({ fullName: repo, tab: "findings", lead })
    : dsHead({ title: "Findings", lead });
  return html(
    layout({
      title: repo ? `Findings · ${repo}` : "Findings · co-maintainer",
      username,
      active: repo ? "/" : "/findings",
      body: `${dsPage(
        `${head}${filters}${dsCard({
          body: table,
          flush: data.items.length > 0,
          foot: pager,
        })}${data.items.length ? shortcutsBar() : ""}`,
      )}
<script>
document.querySelectorAll("[data-autosubmit]").forEach(function(select) {
  select.addEventListener("change", function() { select.form.submit(); });
});
// Close a finding as accepted risk or will not fix, or open it again. The
// reason goes to the audit log.
document.querySelectorAll("[data-finding-action]").forEach(function(button) {
  button.addEventListener("click", async function(event) {
    event.stopPropagation();
    var action = button.getAttribute("data-finding-action");
    var reason = "";
    if (action === "close") {
      reason = window.prompt("Why is this finding closed? For example: accepted risk, will not fix.", "") || "";
    }
    button.disabled = true;
    try {
      var response = await fetch("/api/findings/" + encodeURIComponent(button.getAttribute("data-finding")), {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "co-maintainer" },
        body: JSON.stringify({ action: action, reason: reason })
      });
      if (!response.ok) {
        var body = await response.json().catch(function() { return {}; });
        window.alert((body.error && body.error.message) || "Not saved.");
        button.disabled = false;
        return;
      }
      location.reload();
    } catch (_) {
      button.disabled = false;
    }
  });
});
</script>`,
    }),
  );
}
