/** A finding's references on the dashboard: the same collapsed list a review
 * comment shows when the repository turns references on, shown here always. */
import {
  parseStoredReferences,
  type ReferenceSource,
  type ResolvedReference,
} from "../../review/references.ts";
import { text } from "./layout.ts";
import { icon } from "./ui.ts";

/** Only GitHub links are made clickable. Anything else is plain text. */
function linked(label: string, url: string | undefined): string {
  return url && url.startsWith("https://github.com/")
    ? `<a href="${text(url)}" target="_blank" rel="noopener noreferrer">${text(label)}</a>`
    : text(label);
}

function sourceLinks(sources: ReferenceSource[]): string {
  return sources
    .map((source) =>
      "pr" in source
        ? linked(`#${source.pr}`, source.url)
        : linked(`${source.path}:${source.line}`, source.url),
    )
    .join(", ");
}

function referenceItem(reference: ResolvedReference): string {
  switch (reference.kind) {
    case "system":
      return text("System Prompt");
    case "codebase":
      return text(
        reference.section ? `Codebase · ${reference.section}` : "Codebase",
      );
    case "rule": {
      const newest = reference.sources
        .flatMap((source) =>
          "pr" in source && source.mergedAt ? [source.mergedAt] : [],
        )
        .sort()
        .at(-1)
        ?.slice(0, 7);
      return [
        text(`Rules-${reference.id.slice(1)}`),
        sourceLinks(reference.sources),
        newest ? text(newest) : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "instruction":
      return [
        text(`Instructions-${reference.id.slice(1)}`),
        sourceLinks(reference.sources),
      ]
        .filter(Boolean)
        .join(" · ");
  }
}

/** How many references a line lists: a rule or instruction names each of its
 * sources, anything else is one. A rule learned from four pull requests is
 * four references, so the count matches what opens. */
export function referenceCount(references: ResolvedReference[]): number {
  return references.reduce(
    (sum, reference) =>
      sum +
      ("sources" in reference ? Math.max(1, reference.sources.length) : 1),
    0,
  );
}

/** The collapsed block, or `""` for a finding stored before references. */
export function referencesHtml(stored: string | null | undefined): string {
  const references = parseStoredReferences(stored);
  if (references.length === 0) return "";
  return `<details class="plain"><summary>${icon("chevron-right")}${text(
    `References (${referenceCount(references)})`,
  )}</summary><ul class="list">${references
    .map(
      (reference) =>
        // The inner span keeps the links and the text between them in one line
        // of text: `.grow` is a grid and would give each of them its own row.
        `<li><span class="grow"><span>${referenceItem(reference)}</span></span></li>`,
    )
    .join("")}</ul></details>`;
}
