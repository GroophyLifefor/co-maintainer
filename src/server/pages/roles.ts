/** Settings > Roles: who can do what, read only. The rows come from the
 * permission list and the role definitions the server checks. */
import { ROLES_TABLE_COLUMNS, rolesTableRows } from "../../../ee/rbac/table.ts";
import { escapeHtml, html, layout } from "./layout.ts";
import { dsCard, dsHead, dsPage, dsTable } from "./ds.ts";

export function renderRoles(username: string): Response {
  const table = dsTable({
    columns: ROLES_TABLE_COLUMNS.map((label) => ({ label })),
    rows: rolesTableRows().map((row) => ({ cells: row.map(escapeHtml) })),
  });
  return html(
    layout({
      title: "Roles",
      username,
      active: "/settings/roles",
      body: dsPage(
        `${dsHead({
          title: "Roles",
          lead: "Who can do what on this server.",
          crumbs: [{ label: "Settings" }, { label: "Roles" }],
        })}<div class="cards">${dsCard({
          body: table,
          flush: true,
        })}<p class="hint body">Reviews and Sync started by a team lead use the admin's model key. Actions on GitHub, such as Dismiss review and PR comment commands, follow GitHub permissions.</p>${dsCard(
          {
            title: "Who holds a role",
            body: `<p>Every listed user is a Member. An admin is a user marked as admin. A team lead is set for a team and holds these rights on top of Member, for that team only.</p>`,
          },
        )}</div>`,
      ),
    }),
    200,
    { "cache-control": "no-store" },
  );
}
