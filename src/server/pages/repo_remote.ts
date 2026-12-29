import { allowsPage } from "../allows.ts";
import { html, layout, text, when } from "./layout.ts";
import { dsCard, dsPage, dsRepoHead, dsTable } from "./ds.ts";
import { formatCost } from "./cost.ts";
import { seesCost } from "../../util/repo_scope.ts";
import type { repoRemoteReviews } from "../../services/dashboard.ts";

export function renderRepoRemote(
  username: string,
  fullName: string,
  data: ReturnType<typeof repoRemoteReviews>,
): Response {
  const rows =
    data.items.length === 0
      ? `<div class="empty"><p class="empty-t"><b>No remote reviews yet</b></p><p>Developers run <code>co-maintainer review --remote</code> with a token from <a href="/settings/remote">Settings</a>.</p>${allowsPage("/settings/remote") ? `<a class="btn sm" href="/settings/remote">Create a token</a>` : ""}</div>`
      : dsTable({
          id: "remote",
          columns: [
            { label: "Branch" },
            { label: "Token" },
            { label: "Status" },
            { label: "Findings", right: true },
            ...(seesCost(fullName) ? [{ label: "Cost", right: true }] : []),
            { label: "When" },
          ],
          rows: data.items.map((review) => ({
            cells: [
              `<span class="t"><span><code>${text(review.branch ?? "none")}</code></span></span>`,
              text(review.token_name ?? "none"),
              text(review.status),
              String(review.findings_count ?? 0),
              ...(seesCost(fullName) ? [formatCost(review)] : []),
              `<span class="nowrap muted">${when(review.created_at)}</span>`,
            ],
          })),
        });
  return html(
    layout({
      title: `${fullName} · Remote · co-maintainer`,
      username,
      active: "/",
      body: dsPage(
        `${dsRepoHead({ fullName, tab: "remote" })}${dsCard({
          title: "Remote reviews",
          lead: "Reviews a developer runs before opening a pull request, from their machine or from CI, with co-maintainer review --remote and a token from Remote access. The last 30 days.",
          actions: allowsPage("/settings/remote")
            ? `<a class="btn sm" href="/settings/remote">Remote access</a>`
            : undefined,
          body: rows,
          flush: true,
        })}`,
      ),
    }),
  );
}
