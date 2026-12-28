/** Design-system components, pure string builders.
 *
 * Every class name here comes from the stylesheet block scoped to `.app` /
 * `.focus` (see `styles.css`), so a page must render inside one of those
 * wrappers to be styled. Callers pass pre-escaped HTML for content that may
 * contain markup (table cells, alert bodies), `text()` is the default for
 * plain strings.
 *
 * `field()` always links its label and control, which is what keeps the
 * accessibility sweep honest: a control without an accessible name has no
 * place to hide here.
 */
import { escapeHtml, text } from "./escape.ts";
import { iconNames, sprite } from "./icons.ts";

export { sprite as iconSprite, iconNames };

const KNOWN = new Set<string>(iconNames);

/** One inline lucide icon from the embedded sprite. An unknown name renders
 * nothing rather than a broken `<use>`, so a typo degrades to no icon instead
 * of an empty box. */
export function icon(name: string, cls = ""): string {
  if (!KNOWN.has(name)) return "";
  const extra = cls ? ` ${cls}` : "";
  return `<svg class="ic${extra}" aria-hidden="true"><use href="#i-${escapeHtml(
    name,
  )}"></use></svg>`;
}

/** The save state of a settings page, kept up to date by `client.js`. */
export const SAVE_STATE = `<span class="page-save-state" data-save-state data-state="saved" role="status" aria-live="polite">All changes saved</span>`;

/** The page head of the design system: breadcrumbs, the title, a lead and the
 * actions on the right. `crumbs` are plain names, the last one is the page. It
 * brings its own `.ds` wrapper, so a page whose body is still on the older
 * rules gets the new head all the same. */
export function pageHead(opts: {
  title: string;
  lead: string;
  crumbs?: string[];
  /** Pre-escaped actions, such as the save state or a button. */
  actions?: string;
}): string {
  const crumbs = opts.crumbs?.length
    ? `<nav class="crumbs" aria-label="Breadcrumb">${opts.crumbs
        .map((name, index, all) =>
          index === all.length - 1
            ? `<span aria-current="page">${text(name)}</span>`
            : `<span>${text(name)}</span><span class="slash" aria-hidden="true">/</span>`,
        )
        .join("")}</nav>`
    : "";
  return `<div class="ds"><div class="head-block"><div class="page-head"><div>${crumbs}<h1>${text(
    opts.title,
  )}</h1><p class="lead">${text(opts.lead)}</p></div>${
    opts.actions ? `<div class="actions">${opts.actions}</div>` : ""
  }</div></div></div>`;
}

export function pageHeader(opts: {
  title: string;
  lead?: string;
  /** Pre-escaped lead, for one that carries markup such as `<time>`. */
  leadHtml?: string;
  crumb?: string;
  actions?: string;
}): string {
  const lead = opts.leadHtml ?? (opts.lead ? text(opts.lead) : "");
  return `<div class="ph">
  <div>${opts.crumb ?? ""}<h1>${text(opts.title)}</h1>${
    lead ? `<div class="d">${lead}</div>` : ""
  }</div>
  ${opts.actions ? `<div class="actions-row">${opts.actions}</div>` : ""}
</div>`;
}

/** The repository tabs shared by every repo page. They replace the old second
 * sidebar. The shell owns the only left menu. */
function repoTabs(fullName: string, on: string): string {
  const href = `/repos/${fullName}`;
  const items = [
    { id: "overview", label: "Overview", path: href },
    { id: "pulls", label: "Pull requests", path: `${href}/pulls` },
    { id: "findings", label: "Findings", path: `${href}/findings` },
    { id: "knowledge", label: "Knowledge", path: `${href}/knowledge` },
    { id: "remote", label: "Remote reviews", path: `${href}/remote` },
    { id: "pushes", label: "Pushes", path: `${href}/pushes` },
    {
      id: "settings",
      label: "Repository settings",
      path: `${href}/settings`,
    },
  ];
  return `<nav class="tabs">${items
    .map(
      (item) =>
        `<a href="${item.path}"${on === item.id ? ` class="on"` : ""}>${text(
          item.label,
        )}</a>`,
    )
    .join("")}</nav>`;
}

/** The head of every repository tab, in one order: the breadcrumb, the title
 * with its actions, then the tabs. The breadcrumb always starts with
 * Repositories and the repository, then the tab, then anything deeper. */
export function repoHeader(opts: {
  fullName: string;
  tab: string;
  title: string;
  /** The tab's own crumb, left out on the overview. */
  tabLabel?: string;
  /** Crumbs past the tab, such as a pull request number. */
  deeper?: { label: string; href?: string }[];
  lead?: string;
  leadHtml?: string;
  actions?: string;
}): string {
  const repoHref = `/repos/${opts.fullName}`;
  const items: { label: string; href?: string }[] = [
    { label: "Repositories", href: "/" },
    { label: opts.fullName, href: opts.tabLabel ? repoHref : undefined },
  ];
  if (opts.tabLabel) {
    const deeper = opts.deeper ?? [];
    items.push({
      label: opts.tabLabel,
      href: deeper.length ? `${repoHref}/${opts.tab}` : undefined,
    });
    items.push(...deeper);
  }
  return `${pageHeader({
    title: opts.title,
    lead: opts.lead,
    leadHtml: opts.leadHtml,
    crumb: crumb(items),
    actions: opts.actions,
  })}
  ${repoTabs(opts.fullName, opts.tab)}`;
}

export function crumb(items: { label: string; href?: string }[]): string {
  return `<div class="crumb">${items
    .map((item, i) => {
      const node = item.href
        ? `<a href="${escapeHtml(item.href)}">${text(item.label)}</a>`
        : `<span>${text(item.label)}</span>`;
      return i === 0 ? node : `${icon("chevron-right")}${node}`;
    })
    .join("")}</div>`;
}

export function tabs(
  items: { label: string; href: string; on?: boolean; count?: number }[],
): string {
  return `<nav class="tabs">${items
    .map(
      (item) =>
        `<a href="${escapeHtml(item.href)}"${item.on ? ` class="on"` : ""}>${text(
          item.label,
        )}${
          item.count !== undefined
            ? `<span class="cnt">${text(String(item.count))}</span>`
            : ""
        }</a>`,
    )
    .join("")}</nav>`;
}

export function card(
  body: string,
  opts: { flush?: boolean; red?: boolean; class?: string } = {},
): string {
  const cls = [
    "card",
    opts.flush ? "flush" : "",
    opts.red ? "red" : "",
    opts.class ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<div class="${cls}">${body}</div>`;
}

export function section(
  body: string,
  opts: {
    title?: string;
    count?: number;
    action?: string;
    lead?: string;
    class?: string;
  } = {},
): string {
  const header = opts.title
    ? `<h2>${text(opts.title)}${
        opts.count !== undefined ? `<span class="cnt">${opts.count}</span>` : ""
      }${opts.action ? `<span class="act">${opts.action}</span>` : ""}</h2>`
    : "";
  const lead = opts.lead ? `<div class="lead">${text(opts.lead)}</div>` : "";
  return `<div class="sec${opts.class ? ` ${opts.class}` : ""}">${header}${lead}${body}</div>`;
}

export function foot(body: string): string {
  return `<div class="foot">${body}</div>`;
}

export function table(opts: {
  head: string[];
  rows: string[][];
  empty?: string;
}): string {
  if (opts.rows.length === 0 && opts.empty) {
    return `<div class="sec"><p class="muted">${text(opts.empty)}</p></div>`;
  }
  return `<table><thead><tr>${opts.head
    .map((cell) => `<th>${cell}</th>`)
    .join("")}</tr></thead><tbody>${opts.rows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

export type Tone = "emerald" | "amber" | "red" | "sky" | "neutral";

const TONE_CLASS: Record<Tone, string> = {
  emerald: "b-em",
  amber: "b-am",
  red: "b-red",
  sky: "b-sky",
  neutral: "b-ne",
};

export function badge(
  tone: Tone,
  label: string,
  opts: { icon?: string; class?: string } = {},
): string {
  return `<span class="badge ${TONE_CLASS[tone]}${opts.class ? ` ${opts.class}` : ""}">${
    opts.icon ? icon(opts.icon) : ""
  }${text(label)}</span>`;
}

export function statCard(opts: {
  label: string;
  value: string;
  hint?: string;
  icon?: string;
}): string {
  return `<div class="stat">
  <div class="top">${text(opts.label)}${
    opts.icon ? `<span class="ic">${icon(opts.icon)}</span>` : ""
  }</div>
  <div class="v">${opts.value}</div>
  ${opts.hint ? `<div class="h">${opts.hint}</div>` : ""}
</div>`;
}

export function segmented(
  items: {
    label: string;
    on?: boolean;
    tag?: string;
    tagRec?: boolean;
    icon?: string;
    attrs?: string;
    /** Renders a link instead of a button, for tabs that work without JS. */
    href?: string;
  }[],
): string {
  return `<div class="seg">${items
    .map((item) => {
      const inner = `${item.icon ? icon(item.icon) : ""}${text(item.label)}${
        item.tag
          ? `<span class="tag${item.tagRec ? " rec" : ""}">${text(item.tag)}</span>`
          : ""
      }`;
      const attrs = item.attrs ? ` ${item.attrs}` : "";
      return item.href !== undefined
        ? `<a${item.on ? ` class="on" aria-current="page"` : ""}${attrs} href="${escapeHtml(
            item.href,
          )}">${inner}</a>`
        : `<button type="button"${item.on ? ` class="on"` : ""}${attrs}>${inner}</button>`;
    })
    .join("")}</div>`;
}

/** A labelled switch. `label` is required because it becomes the control's
 * accessible name. There is no other text the switch could borrow. */
export function switchControl(opts: {
  id: string;
  label: string;
  on?: boolean;
  name?: string;
  attrs?: string;
}): string {
  return `<button type="button" class="sw${opts.on ? " on" : ""}" id="${escapeHtml(
    opts.id,
  )}"${opts.name ? ` name="${escapeHtml(opts.name)}"` : ""} role="switch" aria-checked="${
    opts.on ? "true" : "false"
  }" aria-label="${escapeHtml(opts.label)}"${opts.attrs ? ` ${opts.attrs}` : ""}></button>`;
}

export function field(opts: {
  label: string;
  id: string;
  name?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  hint?: string;
  rows?: number;
  required?: boolean;
  autocomplete?: string;
  attrs?: string;
}): string {
  const base = `class="inp" id="${escapeHtml(opts.id)}"${
    opts.name ? ` name="${escapeHtml(opts.name)}"` : ""
  }${opts.required ? " required" : ""}${
    opts.autocomplete ? ` autocomplete="${escapeHtml(opts.autocomplete)}"` : ""
  }${opts.attrs ? ` ${opts.attrs}` : ""}`;
  const control =
    opts.type === "textarea"
      ? `<textarea ${base}${opts.rows ? ` rows="${opts.rows}"` : ""}>${escapeHtml(
          opts.value ?? "",
        )}</textarea>`
      : `<input ${base} type="${escapeHtml(
          opts.type ?? "text",
        )}" value="${escapeHtml(opts.value ?? "")}"${
          opts.placeholder
            ? ` placeholder="${escapeHtml(opts.placeholder)}"`
            : ""
        }>`;
  return `<div class="field">
  <label for="${escapeHtml(opts.id)}">${text(opts.label)}</label>
  ${control}
  ${opts.hint ? `<div class="help">${text(opts.hint)}</div>` : ""}
</div>`;
}

export function dl(items: { k: string; v: string }[]): string {
  return `<dl class="dl">${items
    .map((item) => `<div><dt>${text(item.k)}</dt><dd>${item.v}</dd></div>`)
    .join("")}</dl>`;
}

export function emptyState(opts: {
  title: string;
  text: string;
  icon?: string;
  action?: string;
}): string {
  return `<div class="empty">${
    opts.icon ? `<div class="eic">${icon(opts.icon)}</div>` : ""
  }<div class="t">${text(opts.title)}</div><p>${text(opts.text)}</p>${
    opts.action ? `<div class="a">${opts.action}</div>` : ""
  }</div>`;
}

const ALERT_ICON: Record<Tone, string> = {
  emerald: "circle-check",
  amber: "triangle-alert",
  red: "circle-alert",
  sky: "info",
  neutral: "info",
};

export function alert(
  tone: Tone,
  opts: { title?: string; body: string; icon?: string; action?: string },
): string {
  const mark = opts.icon ? icon(opts.icon) : icon(ALERT_ICON[tone]);
  return `<div class="alert ${TONE_CLASS[tone]}">${mark}<div>${
    opts.title ? `<div class="t">${text(opts.title)}</div>` : ""
  }<p>${opts.body}</p></div>${opts.action ?? ""}</div>`;
}

/** A copyable command or file. A block of several lines scrolls inside its
 * own text, so the Copy button stays at the top right corner. */
export function codeBlock(opts: {
  code: string;
  label?: string;
  attrs?: string;
}): string {
  const multi = opts.code.includes("\n");
  return `<div class="code${multi ? " multi" : ""}"${opts.attrs ? ` ${opts.attrs}` : ""}>${
    opts.label ? `<span class="lbl">${text(opts.label)}</span>` : ""
  }<span>${escapeHtml(opts.code)}</span><button type="button" data-copy title="Copy">${icon(
    "copy",
  )}</button></div>`;
}

export function steps(
  items: {
    title: string;
    detail?: string;
    n?: number;
    state?: "done" | "now";
  }[],
): string {
  return `<div class="steps">${items
    .map((item) => {
      const state = item.state ?? "";
      const mark =
        item.state === "done" ? icon("check") : text(String(item.n ?? ""));
      return `<div class="step${state ? ` ${state}` : ""}">
  <div class="hdr"><span class="n">${mark}</span><div class="b"><div class="ttl">${text(
    item.title,
  )}</div>${
    item.detail ? `<p class="muted">${text(item.detail)}</p>` : ""
  }</div>${icon("chevron-right", "chev")}</div>
</div>`;
    })
    .join("")}</div>`;
}

export function timeline(
  items: { title: string; when?: string; body?: string; icon?: string }[],
): string {
  return `<ul class="timeline">${items
    .map(
      (item) =>
        `<li><span class="ic">${icon(item.icon ?? "circle")}</span><div><div class="strong">${text(
          item.title,
        )}</div>${
          item.when ? `<div class="sub">${text(item.when)}</div>` : ""
        }${item.body ? `<p class="muted">${item.body}</p>` : ""}</div></li>`,
    )
    .join("")}</ul>`;
}

/** The keyboard shortcuts of a list page: a small bar at the bottom that
 * names them, and the panel `?` opens. `client.js` reads `data-kb-list` and
 * `data-kb-search` on the page. `select` is for a list with checkboxes, and
 * `searchLabel` names what `/` focuses. */
export function shortcutsBar(
  opts: { select?: boolean; searchLabel?: string } = {},
): string {
  const search = opts.searchLabel ?? "search";
  const keys: [string[], string][] = [
    [["j", "k"], "move down and up"],
    [["Enter"], "open"],
    ...(opts.select ? [[["x"], "select"] as [string[], string]] : []),
    [["/"], search],
    [["?"], "all shortcuts"],
  ];
  const kbd = (names: string[]) =>
    names.map((name) => `<kbd>${text(name)}</kbd>`).join(" ");
  const bar = keys
    .map(
      ([names, label]) =>
        `<span>${kbd(names)} ${text(label === "move down and up" ? "move" : label)}</span>`,
    )
    .join("");
  const rows = [
    ...keys.slice(0, -1),
    [["Esc"], "close this panel"] as [string[], string],
  ]
    .map(
      ([names, label]) =>
        `<tr><td>${kbd(names)}</td><td>${text(label)}</td></tr>`,
    )
    .join("");
  return `<div class="kbbar" aria-label="Keyboard shortcuts">${bar}</div>
<div class="kbhelp" id="kb-help" role="dialog" aria-modal="true" aria-labelledby="kb-help-title" hidden>
  <div class="kbhelp-hd"><h2 id="kb-help-title">Keyboard shortcuts</h2><button class="btn out sm" type="button" data-kb-close>Close</button></div>
  <table><tbody>${rows}</tbody></table>
  <p class="muted">Shortcuts never fire while you type in a field.</p>
</div>`;
}
