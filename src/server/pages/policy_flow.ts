/** The review policy drawn as the flow it is read in: one step for each rule,
 * "yes" leaving to its result and "no" going on to the next. Built on the server
 * and returned by the policy preview, so the dashboard draws unsaved rules
 * without a second reading of them in the browser. */
import {
  type Association,
  describePolicy,
  type PolicyAction,
  type PolicyFacts,
  type PolicyRule,
  type ReviewPolicy,
} from "../../services/review_policy.ts";
import {
  policyShadows,
  type Shadow,
} from "../../services/review_policy_flow.ts";
import { text } from "./layout.ts";
import { icon } from "./ui.ts";

export const ASSOCIATION_LABEL: Record<Association, string> = {
  OWNER: "Owner",
  MEMBER: "Member",
  COLLABORATOR: "Collaborator",
  CONTRIBUTOR: "Earlier contributor",
  FIRST_TIME_CONTRIBUTOR: "First time contributor",
  FIRST_TIMER: "First timer",
  NONE: "No relation to the repository",
};

const AUTHOR: Record<Association, string> = {
  OWNER: "an owner",
  MEMBER: "a member",
  COLLABORATOR: "a collaborator",
  CONTRIBUTOR: "an earlier contributor",
  FIRST_TIME_CONTRIBUTOR: "a first time contributor",
  FIRST_TIMER: "a first timer",
  NONE: "someone with no relation to the repository",
};

const RESULT: Record<PolicyAction, { label: string; icon: string }> = {
  review: { label: "Reviewed", icon: "check" },
  skip: { label: "Not reviewed", icon: "x" },
  "on-request": { label: "Waits for a request", icon: "timer" },
};

function either(values: string[]): string {
  if (values.length === 0) return "<b>none listed</b>";
  return values
    .map((value) => `<b>${text(value)}</b>`)
    .join(' <i class="pf-or">or</i> ');
}

/** The conditions of one rule in plain words. All of them have to hold. */
function conditions({ when }: PolicyRule): string[] {
  const out: string[] = [];
  if (when.association) {
    out.push(
      `author is ${either(when.association.map((a) => ASSOCIATION_LABEL[a]))}`,
    );
  }
  if (when.fork !== undefined) {
    out.push(when.fork ? "from a fork" : "not from a fork");
  }
  if (when.draft !== undefined) {
    out.push(when.draft ? "is a draft" : "not a draft");
  }
  if (when.bot !== undefined) {
    out.push(when.bot ? "is by a bot" : "not by a bot");
  }
  if (when.labels) out.push(`has label ${either(when.labels)}`);
  if (when.targetBranch) out.push(`into ${either(when.targetBranch)}`);
  const { min, max } = when.changedLines ?? {};
  if (min !== undefined && max !== undefined) {
    out.push(`changes ${min} to ${max} lines`);
  } else if (min !== undefined) {
    out.push(`changes ${min} lines or more`);
  } else if (max !== undefined) {
    out.push(`changes ${max} lines or fewer`);
  }
  return out;
}

/** One pull request an earlier rule takes, saying only what the two rules ask
 * about. */
function example(rules: PolicyRule[], facts: PolicyFacts): string {
  const parts = [`by ${AUTHOR[facts.association as Association]}`];
  if (facts.draft) parts.unshift("that is a draft");
  if (facts.bot) parts.push("opened by a bot");
  if (facts.fork) parts.push("from a fork");
  if (facts.labels?.length) {
    parts.push(`labeled ${facts.labels.join(" and ")}`);
  }
  if (rules.some((rule) => rule.when.targetBranch)) {
    parts.push(`into ${facts.targetBranch}`);
  }
  if (rules.some((rule) => rule.when.changedLines)) {
    const lines = facts.changedLines;
    parts.push(`changing ${lines} ${lines === 1 ? "line" : "lines"}`);
  }
  return `a pull request ${parts.join(" ")}`;
}

function result(action: PolicyAction): string {
  return `<div class="pf-result pf-${action}">${icon(RESULT[action].icon)}<span>${RESULT[action].label}</span></div>`;
}

/** The warning above a step that earlier rules take pull requests from. */
function warning(policy: ReviewPolicy, index: number, shadow: Shadow): string {
  if (!shadow.never && shadow.by.length === 0) return "";
  const rule = policy.rules[index];
  const title = shadow.never
    ? "No pull request ever reaches the next step"
    : "Some pull requests for the next step never reach it";
  const items = shadow.by.map((by) => {
    const other = policy.rules[by.rule - 1]!;
    const name = other.name ? ` (${other.name})` : "";
    const taken = example(rule ? [other, rule] : [other], by.example);
    return `<li><b>Rule ${by.rule}${text(name)}</b> stops ${text(taken)}: <b>${RESULT[by.action].label.toLowerCase()}</b>.</li>`;
  });
  // Nothing stops it, so its own conditions can never all hold.
  if (items.length === 0) {
    items.push("<li>Its conditions can never all be true.</li>");
  }
  return `<div class="pf-warning"><p>${icon("triangle-alert")}<span>${title}</span></p><ul>${items.join("")}</ul></div>`;
}

const DOWN = `<div class="pf-down" aria-hidden="true"></div>`;

/** The diagram, and below it the sentences of the summary it does not draw: who
 * can ask for a review, the round limit and who can skip. */
export function renderPolicyFlow(policy: ReviewPolicy): string {
  const shadows = policyShadows(policy);
  const last = shadows[policy.rules.length]!;
  const steps = policy.rules.map((rule, i) => {
    const parts = conditions(rule);
    const body = parts.length
      ? parts.join('<i class="pf-and">and</i>')
      : "any pull request";
    const taken = shadows.flatMap((shadow, j) =>
      j < policy.rules.length && shadow.by.some((by) => by.rule === i + 1)
        ? [j]
        : [],
    );
    // All of a later rule only when no other rule decides any of it.
    const all = taken.every(
      (j) => shadows[j]!.never && shadows[j]!.by.length === 1,
    );
    const also = taken.length
      ? `<p class="pf-also">Takes ${all ? "all" : "some"} of rule ${taken.map((j) => j + 1).join(", ")}</p>`
      : "";
    const name = rule.name ? `<span>${text(rule.name)}</span>` : "";
    // The invisible copy of the condition makes the diamond twice as tall as its
    // text, so the words stay inside the narrowing shape.
    return `<li class="pf-step${shadows[i]!.never ? " dead" : ""}">
${warning(policy, i, shadows[i]!)}
<p class="pf-name"><b>Rule ${i + 1}</b>${name}</p>
<div class="pf-row">
<div class="pf-test"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="50,0.5 99.5,50 50,99.5 0.5,50"/></svg>
<div class="pf-cond"><span class="sr">If </span>${body}</div><div class="pf-cond pf-ghost" aria-hidden="true">${body}</div>
</div>
<div class="pf-yes"><span>yes<span class="sr">:</span></span></div>
<div class="pf-out">${result(rule.action)}${also}</div>
</div>
${
  parts.length
    ? `<div class="pf-down"><span><span class="sr">If </span>no</span></div>`
    : `<div class="pf-down none" aria-hidden="true"></div>`
}
</li>`;
  });
  const rest = describePolicy(policy).slice(policy.rules.length + 1);
  return `<ol class="pf-list" aria-label="How a pull request is decided, rules in the order they are read">
<li class="pf-from"><div class="pf-start">${icon("git-pull-request")}A pull request comes in</div></li>
<li aria-hidden="true">${DOWN}</li>
${steps.join("")}
<li class="pf-step${last.never ? " dead" : ""}">
${last.never ? warning(policy, policy.rules.length, last) : ""}
<div class="pf-row">
<div class="pf-any">Any other pull request</div>
<div class="pf-yes plain" aria-hidden="true"></div>
<div class="pf-out">${result(policy.default)}</div>
</div>
</li>
</ol>${
    rest.length
      ? `<ul class="pf-rest">${rest.map((line) => `<li>${text(line)}</li>`).join("")}</ul>`
      : ""
  }`;
}
