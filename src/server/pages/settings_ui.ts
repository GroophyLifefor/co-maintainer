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
