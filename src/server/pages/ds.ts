/** Builders for the page content of the design system: the `.ds` wrapper, the
 * page head with its breadcrumb and tabs, badges, notices, stats, tables and
 * lists. Class names come from the `.ds` block of `styles.css`. Callers pass
 * pre-escaped HTML for markup and plain strings to the `text`-taking
 * arguments. A page built with these needs no rule of its own. */
import { escapeHtml, text } from "./escape.ts";
import { icon } from "./ui.ts";

export type DsTone = "ok" | "warn" | "danger" | "info" | "";

/** The wrapper every rebuilt page body sits in. `attrs` (pre-escaped) go on
 * the `.ds` element, which has to stay the direct child of `main`. */
export function dsPage(body: string, attrs = ""): string {
  return `<div class="ds"${attrs ? ` ${attrs}` : ""}><div class="page">${body}</div></div>`;
}

export type DsCrumb = { label: string; href?: string };

export function dsCrumbs(items: DsCrumb[]): string {
  return `<nav class="crumbs" aria-label="Breadcrumb">${items
    .map((item, index) => {
      const last = index === items.length - 1;
      const node = last
        ? `<span aria-current="page">${text(item.label)}</span>`
        : item.href
          ? `<a href="${escapeHtml(item.href)}">${text(item.label)}</a>`
          : `<span>${text(item.label)}</span>`;
      return index === 0
        ? node
        : `<span class="slash" aria-hidden="true">/</span>${node}`;
    })
    .join("")}</nav>`;
}

/** The head block: breadcrumb, title, lead, actions and optional tabs. */
export function dsHead(opts: {
  title: string;
  crumbs?: DsCrumb[];
  lead?: string;
  /** Pre-escaped lead, for one that carries a badge or a `<time>`. */
  leadHtml?: string;
  actions?: string;
  /** On a phone each action takes the whole line, for a head with several. */
  actionsFull?: boolean;
  tabs?: string;
}): string {
  const lead =
    opts.leadHtml !== undefined
      ? opts.leadHtml
      : opts.lead
        ? text(opts.lead)
        : "";
  return `<div class="head-block"><div class="page-head"><div>${
    opts.crumbs?.length ? dsCrumbs(opts.crumbs) : ""
  }<h1>${text(opts.title)}</h1>${lead ? `<p class="lead">${lead}</p>` : ""}</div>${
    opts.actions
      ? `<div class="actions${opts.actionsFull ? " full" : ""}">${opts.actions}</div>`
      : ""
  }</div>${opts.tabs ?? ""}</div>`;
}

/** A tab strip whose tabs are links, so each tab is its own address. */
export function dsTabs(
  label: string,
  items: { label: string; href: string; on?: boolean; count?: number }[],
): string {
  return `<nav class="tabs" aria-label="${escapeHtml(label)}">${items
    .map(
      (item) =>
        `<a role="tab" href="${escapeHtml(item.href)}" aria-selected="${
          item.on ? "true" : "false"
        }"${item.on ? ` aria-current="page"` : ""}>${text(item.label)}${
          item.count !== undefined
            ? ` <span class="n">${item.count}</span>`
            : ""
        }</a>`,
    )
    .join("")}</nav>`;
}

export function dsBadge(
  tone: DsTone,
  label: string,
  opts: { icon?: string; spin?: boolean } = {},
): string {
  const mark = opts.icon ? icon(opts.icon, opts.spin ? "spin" : "") : "";
  return `<span class="badge${tone ? ` ${tone}` : ""}">${mark}${text(label)}</span>`;
}

export function dsNotice(
  tone: Exclude<DsTone, "">,
  opts: {
    title?: string;
    /** Pre-escaped title, for one that carries a `<time>`. */
    titleHtml?: string;
    /** Pre-escaped. */
    body?: string;
    icon?: string;
    /** Pre-escaped buttons and links. */
    actions?: string;
  },
): string {
  const mark = opts.icon ?? (tone === "ok" ? "circle-check" : "circle-alert");
  return `<div class="notice ${tone}" role="${tone === "danger" ? "alert" : "status"}">${icon(
    mark,
  )}<div class="txt"><b>${opts.titleHtml ?? text(opts.title ?? "")}</b>${
    opts.body ? `<p>${opts.body}</p>` : ""
  }</div>${opts.actions ? `<div class="actions">${opts.actions}</div>` : ""}</div>`;
}

export function dsStat(opts: {
  label: string;
  value: string;
  /** Pre-escaped. */
  sub?: string;
  icon?: string;
  href?: string;
}): string {
  // A link cannot hold another link: when the line under the value has its
  // own links, only the value is the link.
  const nested = Boolean(opts.sub?.includes("<a "));
  const value =
    opts.href && nested
      ? `<a href="${escapeHtml(opts.href)}">${text(opts.value)}</a>`
      : text(opts.value);
  const inner = `<span class="k">${opts.icon ? icon(opts.icon) : ""}${text(
    opts.label,
  )}</span><span class="v">${value}</span>${
    opts.sub ? `<span class="s">${opts.sub}</span>` : ""
  }`;
  return opts.href && !nested
    ? `<a href="${escapeHtml(opts.href)}" class="stat">${inner}</a>`
    : `<div class="stat">${inner}</div>`;
}

export function dsStats(stats: string[]): string {
  return `<div class="stats">${stats.join("")}</div>`;
}

/** A card with an optional head (title, lead, actions) and a body. */
export function dsCard(opts: {
  title?: string;
  lead?: string;
  actions?: string;
  /** Pre-escaped. */
  body: string;
  flush?: boolean;
  id?: string;
  danger?: boolean;
  /** Pre-escaped content of the card foot. */
  foot?: string;
}): string {
  const head =
    opts.title || opts.actions
      ? `<div class="card-head"><div>${
          opts.title ? `<h2>${text(opts.title)}</h2>` : ""
        }${opts.lead ? `<p>${text(opts.lead)}</p>` : ""}</div>${
          opts.actions ? `<div class="actions">${opts.actions}</div>` : ""
        }</div>`
      : "";
  return `<section class="card${opts.danger ? " danger-card" : ""}"${
    opts.id ? ` id="${escapeHtml(opts.id)}"` : ""
  }>${head}${
    opts.body
      ? `<div class="card-body${opts.flush ? " flush" : ""}">${opts.body}</div>`
      : ""
  }${opts.foot ? `<div class="card-foot">${opts.foot}</div>` : ""}</section>`;
}

export function dsEmpty(opts: {
  title: string;
  lead?: string;
  /** Pre-escaped lead, for one that carries a link. */
  leadHtml?: string;
  icon?: string;
  actions?: string;
}): string {
  return `<div class="empty"><p class="empty-t">${
    opts.icon ? icon(opts.icon) : ""
  }<b>${text(opts.title)}</b></p>${opts.leadHtml !== undefined ? `<p>${opts.leadHtml}</p>` : opts.lead ? `<p>${text(opts.lead)}</p>` : ""}${
    opts.actions ?? ""
  }</div>`;
}

export type DsColumn = {
  label: string;
  /** Right-aligned, for numbers. */
  right?: boolean;
  /** Narrow column for row actions: the label is for screen readers. */
  action?: boolean;
  /** Narrow column for a row checkbox. `headHtml` is the header's content,
   * such as a select-all box. */
  check?: boolean;
  headHtml?: string;
};

export type DsCell = string;

/** A table. Cells are pre-escaped and the first cell is the row's title. A row
 * with `href` opens on a click anywhere in it. On a phone the rows become
 * lists, using each column label. */
export function dsTable(opts: {
  id?: string;
  /** Extra attributes on the table, such as `data-kb-list`. */
  attrs?: string;
  columns: DsColumn[];
  rows: { cells: DsCell[]; href?: string; attrs?: string }[];
}): string {
  const head = opts.columns
    .map((col) =>
      col.check
        ? `<th scope="col" class="chk">${col.headHtml ?? `<span class="sr">${text(col.label)}</span>`}</th>`
        : col.action
          ? `<th scope="col" class="w-act"><span class="sr">${text(col.label)}</span></th>`
          : `<th scope="col"${col.right ? ` class="r"` : ""}>${text(col.label)}</th>`,
    )
    .join("");
  const body = opts.rows
    .map((row) => {
      const cells = row.cells
        .map((cell, index) => {
          const col = opts.columns[index]!;
          const cls = [
            index === 0 ? "first" : "",
            col.right ? "r" : "",
            col.action ? "w-act" : "",
            col.check ? "chk" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `<td${cls ? ` class="${cls}"` : ""} data-label="${
            col.action || col.check ? "" : escapeHtml(col.label)
          }">${cell}</td>`;
        })
        .join("");
      return `<tr${row.href ? ` data-href="${escapeHtml(row.href)}"` : ""}${
        row.attrs ? ` ${row.attrs}` : ""
      } data-row>${cells}</tr>`;
    })
    .join("");
  return `<div class="tbl-wrap"><table class="tbl"${
    opts.id ? ` id="${escapeHtml(opts.id)}"` : ""
  }${opts.attrs ? ` ${opts.attrs}` : ""}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** The first cell of a row: a title (a link when `href` is given) over a
 * line of detail. Both are pre-escaped. */
export function dsTitleCell(
  title: string,
  href?: string,
  sub?: string,
): string {
  return `<span class="t">${
    href
      ? `<a href="${escapeHtml(href)}">${title}</a>`
      : `<span>${title}</span>`
  }${sub ? `<span class="sub">${sub}</span>` : ""}</span>`;
}

/** A segmented filter whose options are links, so it works without JS. */
export function dsSeg(
  label: string,
  items: { label: string; href: string; on?: boolean; count?: number }[],
): string {
  return `<nav class="seg" aria-label="${escapeHtml(label)}">${items
    .map(
      (item) =>
        `<a href="${escapeHtml(item.href)}" aria-pressed="${
          item.on ? "true" : "false"
        }">${text(item.label)}${
          item.count !== undefined
            ? ` <span class="n">${item.count}</span>`
            : ""
        }</a>`,
    )
    .join("")}</nav>`;
}

/** A search box. It is a GET form, so the page filters on the server. */
export function dsSearch(opts: {
  action: string;
  name: string;
  value: string;
  label: string;
  /** Other query parameters to keep, as hidden fields. */
  keep?: Record<string, string>;
}): string {
  const hidden = Object.entries(opts.keep ?? {})
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
    )
    .join("");
  return `<form class="search-form" method="get" action="${escapeHtml(opts.action)}" role="search"><label class="search"><span class="sr">${text(
    opts.label,
  )}</span>${icon("search")}<input type="search" name="${escapeHtml(
    opts.name,
  )}" value="${escapeHtml(opts.value)}" placeholder="${escapeHtml(
    opts.label,
  )}" autocomplete="off"></label>${hidden}</form>`;
}

const REPO_TABS = [
  { id: "overview", label: "Overview", path: "" },
  { id: "pulls", label: "Pull requests", path: "/pulls" },
  { id: "findings", label: "Findings", path: "/findings" },
  { id: "knowledge", label: "Knowledge", path: "/knowledge" },
  { id: "remote", label: "Remote reviews", path: "/remote" },
  { id: "pushes", label: "Pushes", path: "/pushes" },
  { id: "settings", label: "Settings", path: "/settings" },
];

/** The head of every repository tab, in one order: breadcrumb, title and
 * actions, then the seven tabs. Each tab is its own address. */
export function dsRepoHead(opts: {
  fullName: string;
  tab: string;
  title?: string;
  /** Crumbs past the tab, such as a pull request number. */
  deeper?: DsCrumb[];
  lead?: string;
  leadHtml?: string;
  actions?: string;
  actionsFull?: boolean;
}): string {
  const base = `/repos/${opts.fullName}`;
  const tab = REPO_TABS.find((item) => item.id === opts.tab) ?? REPO_TABS[0]!;
  const deeper = opts.deeper ?? [];
  const crumbs: DsCrumb[] = [
    { label: "Repositories", href: "/" },
    {
      label: opts.fullName,
      href: tab.id === "overview" && !deeper.length ? undefined : base,
    },
  ];
  if (tab.id !== "overview") {
    crumbs.push({
      label: tab.label,
      href: deeper.length ? `${base}${tab.path}` : undefined,
    });
  }
  crumbs.push(...deeper);
  return dsHead({
    title: opts.title ?? opts.fullName,
    crumbs,
    lead: opts.lead,
    leadHtml: opts.leadHtml,
    actions: opts.actions,
    actionsFull: opts.actionsFull,
    tabs: dsTabs(
      opts.fullName,
      REPO_TABS.map((item) => ({
        label: item.label,
        href: `${base}${item.path}`,
        on: item.id === tab.id,
      })),
    ),
  });
}

/** A definition list: a term and its value (pre-escaped) per line. */
export function dsDl(rows: { k: string; v: string }[]): string {
  return `<dl class="dl">${rows
    .map((row) => `<dt>${text(row.k)}</dt><dd>${row.v}</dd>`)
    .join("")}</dl>`;
}

/** A list of rows: a title over a detail line on the left, anything on the
 * right. All strings are pre-escaped. */
export function dsList(
  rows: {
    title: string;
    sub?: string;
    end?: string;
    href?: string;
    /** Extra attributes on the row, pre-escaped. */
    attrs?: string;
  }[],
): string {
  return `<ul class="list">${rows
    .map(
      (row) =>
        `<li${row.href ? ` data-href="${escapeHtml(row.href)}"` : ""}${row.attrs ? ` ${row.attrs}` : ""}><span class="grow">${row.title}${
          row.sub ? `<span class="sub">${row.sub}</span>` : ""
        }</span>${row.end ?? ""}</li>`,
    )
    .join("")}</ul>`;
}

/** A block of code with a Copy button. The button copies the code as shown. */
export function dsCode(code: string, attrs = ""): string {
  return `<div class="code-wrap"${attrs ? ` ${attrs}` : ""}><pre class="code-block"><code>${escapeHtml(
    code,
  )}</code></pre><button type="button" class="btn sm copy" data-copy>${icon("copy")}Copy</button></div>`;
}

/** A severity as the `.sev` mark: P0 and P1 red, P2 amber, P3 plain. */
export function dsSeverity(level: string, name: string): string {
  const mark = ({ P0: "p0", P1: "p1", P2: "p2" } as Record<string, string>)[
    level
  ];
  return `<span class="sev${mark ? ` ${mark}` : ""}" title="${escapeHtml(level)}">${text(name)}</span>`;
}

/** A select that fills the filter bar. The label is for screen readers. */
export function dsSelect(opts: {
  name: string;
  label: string;
  value: string;
  options: { value: string; label: string }[];
}): string {
  return `<label class="sr" for="f-${escapeHtml(opts.name)}">${text(opts.label)}</label><select class="inp" id="f-${escapeHtml(opts.name)}" name="${escapeHtml(
    opts.name,
  )}" data-autosubmit>${opts.options
    .map(
      (option) =>
        `<option value="${escapeHtml(option.value)}"${
          option.value === opts.value ? " selected" : ""
        }>${text(option.label)}</option>`,
    )
    .join("")}</select>`;
}

/** A group of radio choices, each with a name and a line of detail. The
 * wrapper is a fieldset, so the legend names the group for screen readers. */
export function dsChoices(opts: {
  name: string;
  legend: string;
  value: string;
  options: { value: string; label: string; hint: string }[];
  /** Extra attributes on every radio, pre-escaped. */
  attrs?: string;
}): string {
  return `<fieldset class="fieldset"><legend>${text(opts.legend)}</legend><div class="choices">${opts.options
    .map(
      (option) =>
        `<label class="choice"><input type="radio" name="${escapeHtml(opts.name)}" value="${escapeHtml(
          option.value,
        )}"${option.value === opts.value ? " checked" : ""}${opts.attrs ? ` ${opts.attrs}` : ""}><b>${text(
          option.label,
        )}</b><span>${text(option.hint)}</span></label>`,
    )
    .join("")}</div></fieldset>`;
}
