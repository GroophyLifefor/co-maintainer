/** One review's extensions on the dashboard: each result with its fail or
 * skip reason, its media, metrics and findings, and its `markdown`, which the
 * dashboard always keeps even when the GitHub review dropped it for length.
 * Management stays in the CLI. */
import { markdown, money, text } from "./layout.ts";
import { icon } from "./ui.ts";
import { locationOf } from "../../extensions/render_cli.ts";
import {
  effectiveBlocking,
  extensionsCostUsd,
  type ExtensionReport,
} from "../../extensions/report.ts";

function outcome(result: ExtensionReport["results"][number]): string {
  if (result.status === "ok") return result.verdict ?? "ok";
  return result.status;
}

/** Only http and https links are drawn as links, the same rule the schema
 * enforces, so a stored row from anywhere else cannot become a script link. */
function safeLink(url: string, label: string): string {
  return /^https?:\/\//i.test(url)
    ? `<a href="${text(url)}" rel="noopener noreferrer" target="_blank">${text(label)}</a>`
    : text(label);
}

/** Under a review's total: the part the extensions cost. The review's own
 * cost is the total minus this. */
export function extensionCostNote(report: ExtensionReport): string {
  const cost = extensionsCostUsd(report);
  return cost > 0
    ? `<span class="sub">incl. ${money(cost)} extensions</span>`
    : "";
}

/** One block per extension result, in the same frame as a finding. */
export function renderExtensionResults(report: ExtensionReport): string {
  if (report.results.length === 0) return "";
  return report.results
    .map((result) => {
      const findings = report.findings.filter(
        (row) => row.extensionId === result.name,
      );
      const cost =
        result.usage?.costUsd !== undefined
          ? `<span class="hint">${money(result.usage.costUsd)}</span>`
          : "";
      const reason = result.reason ? ` · ${text(result.reason)}` : "";
      const media = result.data.media.length
        ? `<p class="hint body">${result.data.media
            .map(
              (item) => `${text(item.kind)} ${safeLink(item.url, item.label)}`,
            )
            .join(" · ")}</p>`
        : "";
      const metrics = result.data.metrics.length
        ? `<p class="hint body">${result.data.metrics
            .map(
              (metric) =>
                `${text(metric.name)}: ${text(metric.value)}${metric.unit ? ` ${text(metric.unit)}` : ""}`,
            )
            .join(" · ")}</p>`
        : "";
      const list = findings.length
        ? `<ul class="list">${findings
            .map((row) => {
              const where = locationOf(row);
              return `<li><span class="grow">[${text(row.severity)} · ${
                effectiveBlocking(report, row) ? "blocking" : "non-blocking"
              }] ${text(row.title)}${
                where ? ` <code>${text(where)}</code>` : ""
              }</span><span class="hint">${text(
                row.state === "open" ? "still open" : row.state,
              )}</span></li>`;
            })
            .join("")}</ul>`
        : "";
      const body = result.markdown.trim()
        ? `<div class="body">${markdown(result.markdown)}</div>`
        : "";
      const details = result.details
        ? `<details class="plain"><summary>${icon("chevron-right")}Output</summary><pre class="code-block">${text(result.details)}</pre></details>`
        : "";
      return `<div class="finding"><div class="finding-head"><b>${text(result.name)}</b>${cost}</div><p class="hint body">${text(outcome(result))}${reason}</p>${media}${metrics}${list}${body}${details}</div>`;
    })
    .join("");
}
