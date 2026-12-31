import { allows, allowsPage } from "../allows.ts";
import { html, layout, skSlot, when } from "./layout.ts";
import { shortcutsBar } from "./ui.ts";
import {
  dsCard,
  dsEmpty,
  dsPage,
  dsRepoHead,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import { formatCostCell } from "./cost.ts";
import { seesCost } from "../../util/repo_scope.ts";
import type { repoPulls } from "../../services/dashboard.ts";
import type { OpenPull } from "../../github/app.ts";
import { scriptJson } from "./script_json.ts";

type Pulls = ReturnType<typeof repoPulls>;
type Open = { pulls: OpenPull[] | undefined; appConfigured: boolean };

function pullHref(fullName: string, number: number): string {
  return `/repos/${fullName}/pulls/${number}`;
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pullsPager(data: Pulls): string {
  const start = (data.page - 1) * data.per + 1;
  const end = Math.min(data.page * data.per, data.total);
  return data.total === 0
    ? ""
    : `<span>${start}-${end} of ${data.total}</span><div class="pager">${
        data.page > 1
          ? `<a class="btn sm" href="?page=${data.page - 1}">Previous</a>`
          : `<button class="btn sm" type="button" disabled>Previous</button>`
      }${
        end < data.total
          ? `<a class="btn sm" href="?page=${data.page + 1}">Next</a>`
          : `<button class="btn sm" type="button" disabled>Next</button>`
      }</div>`;
}

function reviewedTable(fullName: string, data: Pulls): string {
  return data.items.length === 0
    ? dsEmpty({
        title: "No pull requests reviewed",
        lead: "A review of an open pull request will show up here.",
        icon: "git-pull-request",
      })
    : dsTable({
        id: "reviewed",
        attrs: "data-kb-list",
        columns: [
          { label: "Pull request" },
          { label: "Last reviewed" },
          { label: "Findings", right: true },
          ...(seesCost(fullName) ? [{ label: "Cost", right: true }] : []),
        ],
        rows: data.items.map((item) => ({
          href: pullHref(fullName, item.pr_number),
          cells: [
            dsTitleCell(
              `#${item.pr_number}`,
              pullHref(fullName, item.pr_number),
            ),
            `<span class="nowrap">${when(item.last_reviewed)}</span>`,
            String(item.findings),
            ...(seesCost(fullName) ? [formatCostCell(item)] : []),
          ],
        })),
      });
}

function openPullList(fullName: string, open: Open, review: boolean): string {
  return open.pulls
    ? open.pulls.length === 0
      ? dsEmpty({
          title: "No open pull requests",
          lead: "Open one on GitHub and it will appear here.",
          icon: "git-pull-request",
        })
      : dsTable({
          id: "open",
          attrs: "data-kb-list",
          columns: [
            { label: "Pull request" },
            { label: "Author" },
            { label: "Branch" },
            { label: "Updated" },
            { label: "Actions", action: true },
          ],
          rows: open.pulls.map((pull) => ({
            href: pullHref(fullName, pull.number),
            cells: [
              dsTitleCell(
                `#${pull.number} ${escapeText(pull.title)}`,
                pullHref(fullName, pull.number),
              ),
              `<span class="nowrap">${escapeText(pull.author)}</span>`,
              `<code>${escapeText(pull.headRef)}</code>`,
              `<span class="nowrap muted">${when(pull.updatedAt)}</span>`,
              review
                ? `<div class="row-acts"><button class="btn sm" type="button" data-review-pr="${pull.number}">Review now</button></div>`
                : "",
            ],
          })),
        })
    : open.appConfigured
      ? dsEmpty({
          title: "Open pull requests are unavailable",
          lead: "GitHub did not return a list. You can still start a review by number below.",
          icon: "circle-alert",
        })
      : dsEmpty({
          title: "Connect the GitHub App",
          leadHtml: `Open pull requests are listed once the GitHub App is connected in <a href="/settings/github">Settings</a>. Until then, start a review by number below.`,
          icon: "github",
          actions: allowsPage("/settings/github")
            ? `<a class="btn sm" href="/settings/github">GitHub settings</a>`
            : undefined,
        });
}

function reviewByNumber(review: boolean): string {
  return review
    ? `<div data-async>${skSlot()}${dsCard({
        title: "Review a pull request by number",
        lead: "For a pull request that is not in the list above, such as an older one.",
        body: `<form class="fields one" id="manual-review" novalidate>
        <div class="field"><label for="pr-number">Pull request number</label>
          <div class="row"><input class="inp" id="pr-number" name="prNumber" inputmode="numeric" placeholder="For example 398" required data-kb-search aria-describedby="pr-number-err"><button class="btn" type="submit">Start review</button></div>
          <p class="err" id="pr-number-err" hidden>Enter the number of an open pull request.</p></div>
      </form>`,
      })}</div>`
    : "";
}

function reviewScript(fullName: string): string {
  const [owner, repo] = fullName.split("/");
  const reviewBase = `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/`;
  return `<script>
var manual = document.getElementById("manual-review");
if (manual) manual.addEventListener("submit", function(event) {
  event.preventDefault();
  var input = document.getElementById("pr-number");
  var err = document.getElementById("pr-number-err");
  var number = Number(input.value);
  if (!Number.isSafeInteger(number) || number < 1) {
    err.hidden = false;
    input.setAttribute("aria-invalid", "true");
    input.focus();
    return;
  }
  err.hidden = true;
  input.removeAttribute("aria-invalid");
  postAndGo(${scriptJson(reviewBase)} + number + "/review", {}, "/activity", this.querySelector("button"));
});
document.querySelectorAll("[data-review-pr]").forEach(function(btn) {
  btn.addEventListener("click", function() {
    postAndGo(${scriptJson(reviewBase)} + btn.getAttribute("data-review-pr") + "/review", {}, "/activity", btn);
  });
});
</script>`;
}

function pullsPage(
  username: string,
  fullName: string,
  data: Pulls,
  open: Open,
  parts: {
    pager: string;
    table: string;
    openList: string;
    byNumber: string;
    script: string;
  },
): Response {
  const { pager, table, openList, byNumber, script } = parts;
  return html(
    layout({
      title: `Pull requests · ${fullName}`,
      username,
      active: "/",
      body: `${dsPage(`${dsRepoHead({
        fullName,
        tab: "pulls",
        lead: `${data.stats.pullRequests} reviewed in the last 30 days`,
      })}<div data-async>${skSlot()}${dsCard({
        title: "Open pull requests",
        lead: "From GitHub, newest first. Review now starts a review whatever the policy says.",
        body: openList,
        flush: true,
      })}</div>
    ${byNumber}
    ${dsCard({
      title: "Reviewed in the last 30 days",
      body: table,
      flush: data.items.length > 0,
      foot: pager,
    })}
    ${
      data.items.length || open.pulls?.length
        ? shortcutsBar({ searchLabel: "pull request number" })
        : ""
    }`)}
${script}`,
    }),
  );
}

export function renderRepoPulls(
  username: string,
  fullName: string,
  data: ReturnType<typeof repoPulls>,
  open: { pulls: OpenPull[] | undefined; appConfigured: boolean },
): Response {
  const review = allows("review.run", fullName);
  return pullsPage(username, fullName, data, open, {
    pager: pullsPager(data),
    table: reviewedTable(fullName, data),
    openList: openPullList(fullName, open, review),
    byNumber: reviewByNumber(review),
    script: reviewScript(fullName),
  });
}
