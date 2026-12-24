/** The `reviewMetadata` control, the same on the global Settings page and on a
 * repository's own: a choice, and a tick for each line when only some are
 * shown. */
import {
  METADATA_LINES,
  metadataLinesFrom,
  type MetadataLine,
} from "../../review/metadata.ts";
import { text } from "./layout.ts";
import { fld } from "./settings_ui.ts";

const LINE_LABEL: Record<MetadataLine, string> = {
  activity: "Activity",
  version: "co-maintainer version",
  model: "Model",
  duration: "Duration",
  coverage: "Coverage",
  excluded: "Excluded",
  tools: "Tools",
  companions: "Companions",
  extensions: "Extension lines",
};

/** `inherit` adds the "Server default" choice of a repository, and is what the
 * server runs with then. `lock` is the environment variable that wins. */
export function metadataField(opts: {
  id: string;
  value: string | undefined;
  inherit?: string;
  lock?: string;
}): string {
  const shown = metadataLinesFrom(opts.value);
  const mode = !opts.value
    ? opts.inherit === undefined
      ? "all"
      : ""
    : shown.size === METADATA_LINES.length
      ? "all"
      : shown.size === 0
        ? "none"
        : "some";
  const disabled = opts.lock ? " disabled" : "";
  const option = (value: string, label: string) =>
    `<option value="${value}"${mode === value ? " selected" : ""}>${text(label)}</option>`;
  const inherited =
    opts.inherit === undefined
      ? ""
      : option("", `Server default (${describe(opts.inherit)})`);
  const ticks = METADATA_LINES.map(
    (line) =>
      `<label class="check"><input type="checkbox" id="${opts.id}-${line}" value="${line}"${shown.has(line) ? " checked" : ""}${disabled}><span>${text(LINE_LABEL[line])}</span></label>`,
  ).join("");
  return fld({
    id: opts.id,
    label: "Metadata block of a posted review",
    wide: true,
    control: `<select class="inp" id="${opts.id}" data-metadata${disabled}>${inherited}${option("all", "Show every line")}${option("none", "Hide the block")}${option("some", "Show only the chosen lines")}</select><div id="${opts.id}-lines"${mode === "some" ? "" : " hidden"}><fieldset class="fieldset"><legend>Lines to show</legend><div class="checks">${ticks}</div></fieldset></div>${
      opts.lock
        ? `<p class="hint warn">Set by <code>${text(opts.lock)}</code> on the server, which wins over this field. Remove it there to edit here.</p>`
        : ""
    }`,
    hint: "The Activity page in the dashboard keeps every value.",
    cli: "--review-metadata=all|none|model,duration,…",
  });
}

function describe(value: string): string {
  const shown = metadataLinesFrom(value);
  if (shown.size === METADATA_LINES.length) return "every line";
  if (shown.size === 0) return "hidden";
  return [...shown].map((line) => LINE_LABEL[line]).join(", ");
}

/** Shows the ticks for "only the chosen lines", and `metadataValue(id)` reads
 * the control as the setting's value: null for the server default. */
export const METADATA_SCRIPT = `
document.querySelectorAll("select[data-metadata]").forEach(function(select) {
  select.addEventListener("change", function() {
    document.getElementById(this.id + "-lines").hidden = this.value !== "some";
  });
});
function metadataValue(id) {
  var mode = document.getElementById(id).value;
  if (mode !== "some") return mode || null;
  var ticked = document.getElementById(id + "-lines").querySelectorAll("input:checked");
  return Array.from(ticked, function(box) { return box.value; }).join(",") || "none";
}
`;
