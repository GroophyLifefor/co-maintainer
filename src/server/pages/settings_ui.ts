/** The pieces every settings form is built from: a labelled field with its
 * hint and the CLI flag that sets the same thing, a switch row, a card with a
 * Save button in its foot. Repository settings and the global settings pages
 * both use them, so a field looks and wraps the same in both. */
import { skSlot, text } from "./layout.ts";
import { icon } from "./ui.ts";

/** The CLI flag that sets the same thing, folded away so a long one never
 * pushes a narrow screen. `code` is pre-escaped. */
export function cliFold(code: string): string {
  return `<details class="plain"><summary>${icon("chevron-right")}CLI equivalent</summary><code class="copy-val">${code}</code></details>`;
}

/** A labelled control with an optional hint and the CLI flag that sets the
 * same thing. `control` and `hint` are pre-escaped. */
export function fld(opts: {
  id: string;
  label: string;
  control: string;
  hint?: string;
  cli?: string;
  wide?: boolean;
}): string {
  return `<div class="field${opts.wide ? " wide" : ""}"><label for="${opts.id}">${opts.label}</label>${opts.control}${
    opts.hint ? `<p class="hint">${opts.hint}</p>` : ""
  }${opts.cli ? cliFold(opts.cli) : ""}</div>`;
}

/** A switch with its label and an optional line under it. */
export function toggle(opts: {
  id: string;
  label: string;
  checked: boolean;
  desc?: string;
  cli?: string;
}): string {
  return `<div class="toggle-row wide"><input type="checkbox" role="switch" class="switch" id="${opts.id}"${
    opts.checked ? " checked" : ""
  }><div class="txt"><label for="${opts.id}">${opts.label}</label>${
    opts.desc ? `<span>${opts.desc}</span>` : ""
  }${opts.cli ? cliFold(opts.cli) : ""}</div></div>`;
}

/** One settings card: a title, a lead, an optional badge, the fields and a
 * Save button in the foot. `lead`, `badge`, `body` and `save` are
 * pre-escaped. `async: false` leaves out the saving skeleton, for a card with
 * nothing to save. */
export function settingsCard(opts: {
  id?: string;
  title: string;
  lead?: string;
  badge?: string;
  body: string;
  save?: string;
  async?: boolean;
  flush?: boolean;
}): string {
  const live = opts.async !== false;
  return `<section class="card"${live ? " data-async" : ""}${opts.id ? ` id="${opts.id}"` : ""}>${live ? skSlot() : ""}<div class="card-head"><div><h2>${text(
    opts.title,
  )}</h2>${opts.lead ? `<p>${opts.lead}</p>` : ""}</div>${
    opts.badge ? `<div class="actions">${opts.badge}</div>` : ""
  }</div><div class="card-body${opts.flush ? " flush" : ""}">${opts.body}</div>${
    opts.save ? `<div class="card-foot">${opts.save}</div>` : ""
  }</section>`;
}

export const saveButton = (id: string, label = "Save"): string =>
  `<button type="button" class="btn pri" id="${id}">${label}</button>`;

/** How a review can be posted. Each label is short enough for the select to
 * show it whole on a phone, and `hint` is the sentence under the select that says
 * the rest. Repository settings and the server defaults both use these, so a
 * choice reads the same in both. */
export const REVIEW_EVENTS: { value: string; label: string; hint: string }[] = [
  {
    value: "auto",
    label: "Approve or request changes",
    hint: "Approve or request changes: approves, or requests changes when a finding blocks, and only comments on pull requests from forks.",
  },
  {
    value: "auto-forks",
    label: "Approve or request, forks too",
    hint: "Approve or request, forks too: the same, and pull requests from forks are approved or blocked too.",
  },
  {
    value: "comment",
    label: "Comment only",
    hint: "Comment only: never approves and never blocks, so people decide the merge and the bot does not count toward required approvals.",
  },
];

/** The label of a review event, `auto` when it is not set. */
export function reviewEventLabel(value: string | undefined): string {
  return (
    REVIEW_EVENTS.find((item) => item.value === value) ?? REVIEW_EVENTS[0]!
  ).label;
}

/** The options of a review event select, `selected` chosen. */
export function reviewEventOptions(selected: string): string {
  return REVIEW_EVENTS.map(
    (item) =>
      `<option value="${item.value}"${item.value === selected ? " selected" : ""}>${text(item.label)}</option>`,
  ).join("");
}

/** The hint under a review event select: one sentence per choice. */
export const reviewEventHint = (): string =>
  REVIEW_EVENTS.map((item) => text(item.hint)).join(" ");
