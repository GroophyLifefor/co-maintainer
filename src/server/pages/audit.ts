/** Settings > Audit log: who did what on this server, and when. Filters by
 * kind and person live in the URL, like every other list. */
import { escapeHtml, html, layout, text, when } from "./layout.ts";
import {
  dsCard,
  dsEmpty,
  dsHead,
  dsNotice,
  dsPage,
  dsSelect,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import {
  AUDIT_KINDS,
  type AuditKind,
  type AuditRow,
} from "../../store/audit.ts";

export const AUDIT_PER_PAGE = 50;

export const AUDIT_KIND_WORDS: Record<AuditKind, string> = {
  settings: "Settings",
  "repo-settings": "Repository settings",
  token: "Remote tokens",
  repo: "Repositories",
  "sign-in": "Sign-ins",
  user: "Users",
  team: "Teams",
  review: "Reviews started",
  dismiss: "Dismissed failures",
  update: "Updates",
  license: "License",
};

export type AuditQuery = { kind?: AuditKind; actor?: string; page: number };

export function parseAuditQuery(params: URLSearchParams): AuditQuery {
  const kind = params.get("kind") ?? "";
  const page = Number(params.get("page") ?? 1);
  return {
    kind: (AUDIT_KINDS as string[]).includes(kind)
      ? (kind as AuditKind)
      : undefined,
    actor: params.get("actor")?.trim().slice(0, 100) || undefined,
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

function auditHref(query: AuditQuery, page = 1): string {
  const params = new URLSearchParams();
  if (query.kind) params.set("kind", query.kind);
  if (query.actor) params.set("actor", query.actor);
  if (page > 1) params.set("page", String(page));
  const encoded = params.toString();
  return encoded ? `/settings/audit?${encoded}` : "/settings/audit";
}

function changesCell(row: AuditRow): string {
  if (row.changes.length === 0) return "";
  return `<ul class="audit-changes">${row.changes
    .map(
      (change) =>
        `<li><span>${text(change.setting)}</span>: ${text(
          change.from,
        )} to ${text(change.to)}</li>`,
    )
    .join("")}</ul>`;
}

export function renderAudit(
  username: string,
  query: AuditQuery,
  data: { items: AuditRow[]; total: number; actors: string[] },
): Response {
  const per = AUDIT_PER_PAGE;
  const start = (query.page - 1) * per + 1;
  const end = Math.min(query.page * per, data.total);
  const filtered = Boolean(query.kind || query.actor);
  const filters = `<form class="filters" method="get" action="/settings/audit" id="audit-filters">
    ${dsSelect({
      name: "kind",
      label: "Kind",
      value: query.kind ?? "",
      options: [
        { value: "", label: "Every kind" },
        ...AUDIT_KINDS.map((kind) => ({
          value: kind,
          label: AUDIT_KIND_WORDS[kind],
        })),
      ],
    })}
    ${dsSelect({
      name: "actor",
      label: "Person",
      value: query.actor ?? "",
      options: [
        { value: "", label: "Everyone" },
        ...data.actors.map((actor) => ({ value: actor, label: actor })),
      ],
    })}
    <noscript><button type="submit" class="btn sm">Filter</button></noscript>
    ${filtered ? `<a class="btn sm" href="/settings/audit">Show all</a>` : ""}
  </form>`;
  const table =
    data.items.length === 0
      ? dsEmpty({
          title: filtered ? "Nothing fits this filter" : "Nothing yet",
          lead: filtered
            ? "Try another kind or person."
            : "Settings changes, tokens, repositories, sign-ins, reviews started, dismissed failures and updates show up here.",
        })
      : dsTable({
          id: "audit-table",
          columns: [
            { label: "What" },
            { label: "Who" },
            { label: "When" },
            { label: "Changes" },
          ],
          rows: data.items.map((row) => ({
            cells: [
              dsTitleCell(
                text(row.summary),
                undefined,
                `${row.target ? `${text(row.target)} · ` : ""}${text(AUDIT_KIND_WORDS[row.kind] ?? row.kind)}`,
              ),
              text(row.actor),
              `<span class="muted">${when(row.at)}</span>`,
              changesCell(row),
            ],
          })),
        });
  const pager = data.items.length
    ? `<span>${start}-${end} of ${data.total}</span><div class="pager">${
        query.page > 1
          ? `<a class="btn sm" href="${escapeHtml(auditHref(query, query.page - 1))}">Previous</a>`
          : `<button class="btn sm" type="button" disabled>Previous</button>`
      }${
        end < data.total
          ? `<a class="btn sm" href="${escapeHtml(auditHref(query, query.page + 1))}">Next</a>`
          : `<button class="btn sm" type="button" disabled>Next</button>`
      }</div>`
    : "";
  return html(
    layout({
      title: "Audit log · co-maintainer",
      username,
      active: "/settings/audit",
      body: `${dsPage(
        `${dsHead({
          title: "Audit log",
          lead: "Who did what on this server, and when. Secrets are never shown.",
          crumbs: [{ label: "Settings" }, { label: "Audit log" }],
        })}${filters}${dsCard({
          id: "audit",
          body: table,
          flush: data.items.length > 0,
          foot: pager,
        })}`,
      )}
<script>
document.querySelectorAll("[data-autosubmit]").forEach(function(select) {
  select.addEventListener("change", function() {
    select.form.submit();
  });
});
</script>`,
    }),
  );
}

/** The page while the audit module is closed: no license, or one that ended.
 * The log keeps being written, so what was recorded shows again when the
 * module opens. */
export function renderAuditClosed(username: string): Response {
  return html(
    layout({
      title: "Audit log · co-maintainer",
      username,
      active: "/settings/license",
      body: dsPage(
        `${dsHead({
          title: "Audit log",
          lead: "The audit log is an Enterprise module and it is closed on this server.",
          crumbs: [{ label: "Settings" }, { label: "Audit log" }],
        })}<div id="audit">${dsNotice("info", {
          title: "Nothing is lost",
          icon: "info",
          body: `Changes are still recorded and show here again when a license that includes the audit log is loaded. Reviews are not affected. <a href="/settings/license">See the license</a>.`,
        })}</div>`,
      ),
    }),
  );
}
