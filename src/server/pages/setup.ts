/** `/setup`: the setup checklist as a step by step wizard. The four required
 * steps come from `setupChecklist`, the same list the home banner and the
 * menu count, then one optional step shows how a review comment looks. Each
 * step is its own URL, `?step=<id>`, so Back and Next are plain links. */
import { escapeHtml, html, layout, text } from "./layout.ts";
import { icon } from "./ui.ts";
import { severityName } from "./finding_bits.ts";
import {
  dsBadge,
  dsCard,
  dsChoices,
  dsHead,
  dsPage,
  dsSeverity,
} from "./ds.ts";
import type { SetupItem } from "../../services/setup_checklist.ts";
import { isBlocking, type ReviewBlocking } from "../../review/blocking.ts";

/** The optional last step, outside the required count. */
export const LOOK_STEP = "look";

type Step = SetupItem & { optional?: boolean };

function lookStep(blocking: ReviewBlocking | undefined): Step {
  return {
    id: LOOK_STEP,
    title: "How reviews look",
    detail: blocking
      ? "The blocking rule is saved. Change it here any time."
      : "Pick how a review decides a blocking finding, and see a review comment change as you go.",
    done: blocking !== undefined,
    href: `/setup?step=${LOOK_STEP}`,
    linkLabel: "Choose",
    optional: true,
  };
}

/** Two findings whose model labels disagree with the severity rule, so the
 * preview shows what each rule changes. */
const SAMPLE = [
  {
    severity: "P1",
    label: "non-blocking",
    path: "src/cache.ts",
    symbol: "readEntry",
    title: "The cache key leaves out the locale",
    body: "A user with another locale reads the wrong entry.",
    reference: "Guide rule: Cache keys name every input",
  },
  {
    severity: "P2",
    label: "blocking",
    path: "src/format.ts",
    symbol: "formatDuration",
    title: "Durations over a day lose their days",
    body: "A 26 hour job shows as 2 hours.",
    reference: "Codebase convention: Durations go through formatDuration",
  },
];

/** One finding of the preview, for one blocking rule. */
function findingHtml(
  finding: (typeof SAMPLE)[number],
  mode: ReviewBlocking,
): string {
  const blocks = isBlocking(mode, {
    severity: finding.severity,
    text: `[${finding.severity} · ${finding.label}]`,
  });
  return `<div class="f" data-when-blocking="${mode}">
    <div class="finding-head">${dsSeverity(finding.severity, severityName(finding.severity))}${dsBadge(
      blocks ? "danger" : "",
      blocks ? "Blocking" : "Not blocking",
    )}<b>${text(finding.title)}</b></div>
    <code>${text(finding.path)}: ${text(finding.symbol)}</code>
    <p class="hint body">${text(finding.body)}</p>
    <p class="hint" data-when-refs="on">${text(finding.reference)}</p>
  </div>`;
}

function summaryHtml(mode: ReviewBlocking): string {
  const blocking = SAMPLE.filter((finding) =>
    isBlocking(mode, {
      severity: finding.severity,
      text: `[${finding.severity} · ${finding.label}]`,
    }),
  ).length;
  return `<p data-when-blocking="${mode}">Summary: 2 new findings, ${blocking} blocking. ${
    blocking > 0 ? "Changes requested." : "No blocking findings."
  }</p>`;
}

const DIAGRAM_SOURCE: Record<string, string> = {
  mermaid: "```mermaid\nflowchart LR\n  request --> readEntry --> cache\n```",
  plantuml:
    "```plantuml\n@startuml\nrequest -> readEntry\nreadEntry -> cache\n@enduml\n```",
};

const DIAGRAM_NOTE: Record<string, string> = {
  mermaid: "Mermaid: GitHub draws it from the text in the comment.",
  plantuml: "PlantUML: the comment holds a PlantUML block.",
  "plantuml-server":
    "PlantUML server: the comment links an image from a PlantUML server.",
};

/** A review comment that follows the options as they change. Every variant
 * is in the page, the options only switch which one shows. */
function lookBody(blocking: ReviewBlocking | undefined): string {
  const current = blocking ?? "model";
  const refsOptions = [
    ["off", "Without references"],
    ["on", "With references"],
  ];
  const select = (id: string, label: string, options: string[][]) =>
    `<label class="sr" for="${id}">${text(label)}</label><select class="inp" id="${id}" data-look="${id.replace("look-", "")}">${options
      .map(
        ([value, name], index) =>
          `<option value="${value}"${index === 0 ? " selected" : ""}>${text(name)}</option>`,
      )
      .join("")}</select>`;
  return `<form class="setup-look" novalidate>
    <div class="split">
      ${dsChoices({
        name: "blocking",
        legend: "When a finding blocks the merge",
        value: current,
        options: [
          {
            value: "model",
            label: "The model decides",
            hint: "The model labels each finding. A P0 always blocks.",
          },
          {
            value: "severity",
            label: "By severity",
            hint: "P0 and P1 block, P2 and P3 never do, whatever the model said.",
          },
        ],
        attrs: 'data-look="blocking"',
      })}
      <div class="gh-comment" id="rv-preview" aria-label="Preview of a review comment" aria-live="polite">
        <div class="who"><span class="av" aria-hidden="true">CO</span><b>co-maintainer</b><span class="hint">reviewed this pull request</span></div>
        ${summaryHtml("model")}${summaryHtml("severity")}
        ${SAMPLE.map((finding) => findingHtml(finding, "model") + findingHtml(finding, "severity")).join("")}
        <svg class="diagram" viewBox="0 0 320 64" role="img" aria-label="Diagram: a request reads the cache entry"><g fill="none" stroke="currentColor" stroke-width="1"><rect x="4" y="16" width="80" height="32" rx="6"/><rect x="120" y="16" width="80" height="32" rx="6"/><rect x="236" y="16" width="80" height="32" rx="6"/><path d="M84 32h36M200 32h36"/></g><g fill="currentColor" text-anchor="middle"><text x="44" y="36">request</text><text x="160" y="36">readEntry</text><text x="276" y="36">cache</text></g></svg>
        ${Object.entries(DIAGRAM_NOTE)
          .map(
            ([value, note]) =>
              `<div data-when-diagram="${value}"><p class="hint">${text(note)}</p>${
                DIAGRAM_SOURCE[value]
                  ? `<pre class="rv-code">${text(DIAGRAM_SOURCE[value])}</pre>`
                  : ""
              }</div>`,
          )
          .join("")}
        <div class="filters"><div class="push start"><span class="hint">Only in this preview. Set it per repository in the repository settings, under Review tools and limits:</span>${select(
          "look-diagram",
          "Diagram language, preview only",
          [
            ["mermaid", "Mermaid diagrams"],
            ["plantuml", "PlantUML diagrams"],
            ["plantuml-server", "PlantUML server diagrams"],
          ],
        )}${select("look-refs", "References in the comment, preview only", refsOptions)}</div></div>
      </div>
    </div>
  </form>`;
}

const LOOK_SCRIPT = `
(function() {
  var form = document.querySelector(".setup-look");
  if (!form) return;
  var state = {
    blocking: form.querySelector('input[name="blocking"]:checked').value,
    diagram: "mermaid",
    refs: "off"
  };
  function show() {
    form.querySelectorAll("[data-when-blocking],[data-when-diagram],[data-when-refs]").forEach(function(el) {
      var hide = false;
      ["blocking", "diagram", "refs"].forEach(function(name) {
        var want = el.getAttribute("data-when-" + name);
        if (want !== null && want !== state[name]) hide = true;
      });
      el.hidden = hide;
    });
  }
  form.addEventListener("change", function(event) {
    var input = event.target;
    var name = input.getAttribute && input.getAttribute("data-look");
    if (!name) return;
    state[name] = input.value;
    show();
  });
  show();
  document.getElementById("save-look").addEventListener("click", function() {
    var btn = this;
    var card = btn.closest("[data-async]");
    var value = document.querySelector('input[name="blocking"]:checked').value;
    run(btn, card, async function() {
      await api("PUT", "/api/settings", { reviewBlocking: value });
      saved(btn, card);
    });
  });
})();
`;

export function renderSetup(
  username: string,
  checklist: SetupItem[],
  opts: { step?: string; blocking?: ReviewBlocking } = {},
): Response {
  const doneCount = checklist.filter((item) => item.done).length;
  const allDone = doneCount === checklist.length;
  const steps: Step[] = [...checklist, lookStep(opts.blocking)];
  // Without a step in the URL, the first step not done yet.
  const firstOpen = steps.findIndex((step) => !step.done);
  const asked = steps.findIndex((step) => step.id === opts.step);
  const at = asked >= 0 ? asked : firstOpen >= 0 ? firstOpen : steps.length - 1;
  const step = steps[at]!;
  const href = (index: number) => `/setup?step=${steps[index]!.id}`;
  const progress = `<nav class="steps" aria-label="Setup steps">${steps
    .map(
      (item, index) =>
        `<a href="${href(index)}"${item.done ? ` class="done"` : ""}${
          index === at ? ` aria-current="step"` : ""
        }><span class="n">${item.done ? icon("check") : index + 1}</span>${text(
          item.title,
        )}${item.optional ? ` <span class="hint">(optional)</span>` : ""}</a>`,
    )
    .join("")}</nav>`;
  const status = step.done
    ? dsBadge("ok", "Done", { icon: "circle-check" })
    : step.optional
      ? dsBadge("", "Optional")
      : dsBadge("warn", "To do");
  const back =
    at > 0
      ? `<a class="btn" href="${href(at - 1)}" rel="prev">Back</a>`
      : `<button class="btn" type="button" disabled>Back</button>`;
  const next =
    at < steps.length - 1
      ? `<a class="btn${step.done || step.optional ? " pri" : ""}" href="${href(
          at + 1,
        )}" rel="next">${step.done || step.optional ? "Next" : "Skip for now"}</a>`
      : `<a class="btn pri" href="/">Finish</a>`;
  const body =
    step.id === LOOK_STEP
      ? `${lookBody(opts.blocking)}<div class="actions start">${back}<button class="btn" type="button" id="save-look">Save blocking rule</button>${next}</div>`
      : `<p class="hint body">${
          step.done
            ? "This step is done. Go on to the next one or change it."
            : "Come back here when it is done, or skip it for now."
        }</p><div class="actions start">${back}<a class="btn${step.done ? "" : " pri"}" href="${escapeHtml(
          step.href,
        )}">${step.done ? "Change" : text(step.linkLabel)}</a>${next}</div>`;
  return html(
    layout({
      title: "Setup · co-maintainer",
      username,
      active: "/setup",
      body: `${dsPage(
        `${dsHead({
          title: "Setup",
          lead: `${allDone ? "All set. " : ""}${doneCount} of ${checklist.length} done · step ${at + 1} of ${steps.length}`,
        })}${progress}<div data-async data-step="${escapeHtml(step.id)}">${dsCard(
          {
            title: `${at + 1}. ${step.title}`,
            lead: step.detail,
            actions: status,
            body,
          },
        )}</div>`,
      )}${step.id === LOOK_STEP ? `<script>${LOOK_SCRIPT}</script>` : ""}`,
    }),
  );
}
