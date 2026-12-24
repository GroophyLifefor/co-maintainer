/** The diagram has to say what the policy does. These tests read the drawn
 * steps in their own words, walk pull requests through them, and compare the
 * answer with `evaluatePolicy`, which is what the webhook runs. */
import { test } from "node:test";
import {
  ASSOCIATIONS,
  evaluatePolicy,
  type PolicyAction,
  type PolicyFacts,
  type PolicyRule,
  type ReviewPolicy,
  TEMPLATES,
  withDefaults,
} from "../../services/review_policy.ts";
import { policyShadows } from "../../services/review_policy_flow.ts";
import { ASSOCIATION_LABEL, renderPolicyFlow } from "./policy_flow.ts";

const release: PolicyRule = {
  name: "release-trail-pr",
  when: { labels: ["release-trail-pr"] },
  action: "skip",
};
const base = TEMPLATES["trusted-auto"]!.rules!;

function custom(rules: PolicyRule[], fallback: PolicyAction): ReviewPolicy {
  return withDefaults({ rules, default: fallback });
}

const POLICIES: Record<string, ReviewPolicy> = {
  everyone: withDefaults(TEMPLATES.everyone!),
  "trusted-auto": withDefaults(TEMPLATES["trusted-auto"]!),
  "on-request-only": withDefaults(TEMPLATES["on-request-only"]!),
  "empty custom": custom([], "review"),
  "release below": custom([...base, release], "on-request"),
  "release above": custom(
    [base[0]!, base[1]!, release, base[2]!],
    "on-request",
  ),
  "every condition": custom(
    [
      {
        name: "our people",
        when: { association: ["OWNER", "MEMBER"], fork: false, draft: false },
        action: "review",
      },
      {
        when: {
          association: ["FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER"],
          changedLines: { min: 300 },
          targetBranch: ["main", "next"],
        },
        action: "on-request",
      },
      { when: { changedLines: { min: 10, max: 20 } }, action: "skip" },
      { when: { labels: ["WIP", "blocked"], bot: false }, action: "skip" },
      { when: { fork: true, changedLines: { max: 5 } }, action: "review" },
    ],
    "skip",
  ),
  "nothing left after a catch-all": custom(
    [{ name: "everything", when: {}, action: "review" }, release],
    "skip",
  ),
  "conditions that cannot hold": custom(
    [{ when: { changedLines: { min: 9, max: 3 } }, action: "skip" }],
    "review",
  ),
};

function pullRequests(policy: ReviewPolicy): PolicyFacts[] {
  const labels = new Set(policy.rules.flatMap((r) => r.when.labels ?? []));
  let carried: string[][] = [[]];
  for (const label of labels) {
    carried = carried.flatMap((set) => [set, [...set, label.toUpperCase()]]);
  }
  const branches = new Set(
    policy.rules.flatMap((r) => r.when.targetBranch ?? []),
  );
  const lines = new Set([0, 1, 1000]);
  for (const { when } of policy.rules) {
    for (const bound of [when.changedLines?.min, when.changedLines?.max]) {
      if (bound === undefined) continue;
      for (const near of [bound - 1, bound, bound + 1]) {
        if (near >= 0) lines.add(near);
      }
    }
  }
  const out: PolicyFacts[] = [];
  for (const draft of [false, true])
    for (const bot of [false, true])
      for (const fork of [false, true])
        for (const association of ASSOCIATIONS)
          for (const has of carried)
            for (const targetBranch of [...branches, "other"])
              for (const changedLines of lines)
                out.push({
                  draft,
                  bot,
                  fork,
                  association,
                  labels: has,
                  targetBranch,
                  changedLines,
                });
  return out;
}

const RESULTS: Record<string, PolicyAction> = {
  Reviewed: "review",
  "Not reviewed": "skip",
  "Waits for a request": "on-request",
};

/** Whether a drawn condition holds, read the way a person reads it. */
function holds(words: string, facts: PolicyFacts): boolean {
  const named = (prefix: string) => words.slice(prefix.length).split(" or ");
  if (words === "any pull request") return true;
  if (words === "from a fork") return facts.fork === true;
  if (words === "not from a fork") return facts.fork === false;
  if (words === "is a draft") return facts.draft;
  if (words === "not a draft") return !facts.draft;
  if (words === "is by a bot") return facts.bot;
  if (words === "not by a bot") return !facts.bot;
  if (words.startsWith("author is ")) {
    const label =
      ASSOCIATION_LABEL[facts.association as keyof typeof ASSOCIATION_LABEL];
    return named("author is ").includes(label);
  }
  if (words.startsWith("has label ")) {
    const has = (facts.labels ?? []).map((l) => l.toLowerCase());
    return named("has label ").some((l) => has.includes(l.toLowerCase()));
  }
  if (words.startsWith("into ")) {
    return named("into ").includes(facts.targetBranch!);
  }
  const lines = facts.changedLines!;
  const between = /^changes (\d+) to (\d+) lines$/.exec(words);
  if (between) {
    return lines >= Number(between[1]) && lines <= Number(between[2]);
  }
  const bound = /^changes (\d+) lines or (more|fewer)$/.exec(words);
  if (!bound) throw new Error(`a condition nobody can read: ${words}`);
  return bound[2] === "more"
    ? lines >= Number(bound[1])
    : lines <= Number(bound[1]);
}

/** The steps as drawn: their conditions and result, the default last. */
function drawn(policy: ReviewPolicy) {
  return renderPolicyFlow(policy)
    .split('<li class="pf-step')
    .slice(1)
    .map((step) => {
      const cond =
        /<div class="pf-cond"><span class="sr">If <\/span>(.*?)<\/div>/s
          .exec(step)?.[1]
          ?.split('<i class="pf-and">and</i>')
          .map((part) => part.replace(/<[^>]*>/g, ""));
      const label =
        /<div class="pf-result [a-z-]+">.*?<span>(.*?)<\/span>/s.exec(
          step,
        )![1]!;
      return { conditions: cond ?? [], action: RESULTS[label]! };
    });
}

test("the drawn steps decide every pull request as the policy does", () => {
  for (const [name, policy] of Object.entries(POLICIES)) {
    const steps = drawn(policy);
    if (steps.length !== policy.rules.length + 1) {
      throw new Error(`${name}: ${steps.length} steps`);
    }
    for (const facts of pullRequests(policy)) {
      const step = steps.find((s) =>
        s.conditions.every((words) => holds(words, facts)),
      )!;
      const wanted = evaluatePolicy(policy, facts);
      const at = (wanted.rule ?? steps.length) - 1;
      if (step.action !== wanted.action || steps.indexOf(step) !== at) {
        throw new Error(`${name}: ${JSON.stringify(facts)}`);
      }
    }
  }
});

test("the warnings are the ones trying every pull request finds", () => {
  for (const [name, policy] of Object.entries(POLICIES)) {
    const facts = pullRequests(policy);
    policyShadows(policy).forEach((shadow, index) => {
      const rule = policy.rules[index];
      const action = rule?.action ?? policy.default;
      const about = rule
        ? facts.filter(
            (f) => evaluatePolicy(custom([rule], "review"), f).rule !== null,
          )
        : facts;
      const deciders = about.map((f) => evaluatePolicy(policy, f).rule);
      const never = !deciders.some((n) => n === null || n > index);
      const by = [...new Set(deciders.filter((n) => n !== null && n <= index))]
        .filter((n) => never || policy.rules[n! - 1]!.action !== action)
        .sort((a, b) => a! - b!);
      const got = JSON.stringify([shadow.never, shadow.by.map((d) => d.rule)]);
      if (got !== JSON.stringify([never, by])) {
        throw new Error(`${name}, step ${index + 1}: ${got}`);
      }
      for (const { rule: n, example } of shadow.by) {
        if (evaluatePolicy(policy, example).rule !== n) {
          throw new Error(`${name}: the example for rule ${n} is not its own`);
        }
      }
    });
  }
});

test("a release pull request by an owner stops at the trusted author rule until the release rule moves up", () => {
  const before = renderPolicyFlow(POLICIES["release below"]!);
  const stopped =
    "<li><b>Rule 3 (trusted author)</b> stops a pull request by an owner labeled release-trail-pr: <b>reviewed</b>.</li>";
  if (!before.includes(stopped)) throw new Error(before);
  const after = renderPolicyFlow(POLICIES["release above"]!);
  if (after.includes(stopped)) throw new Error(after);
  if (
    !after.includes(
      "<li><b>Rule 3 (release-trail-pr)</b> stops a pull request by an owner labeled release-trail-pr: <b>not reviewed</b>.</li>",
    )
  ) {
    throw new Error(after);
  }
});

test("the trusted authors preset warns once, about drafts and bot authors", () => {
  const html = renderPolicyFlow(POLICIES["trusted-auto"]!);
  const warnings = html.split('<div class="pf-warning">').length - 1;
  if (
    warnings !== 1 ||
    !html.includes("a pull request that is a draft by an owner") ||
    !html.includes("a pull request by an owner opened by a bot")
  ) {
    throw new Error(html);
  }
});

test("an earlier rule takes all of a later one only when it is the one decider", () => {
  const html = renderPolicyFlow(
    custom(
      [
        { when: { draft: true }, action: "skip" },
        { when: { draft: false }, action: "review" },
        { when: {}, action: "on-request" },
      ],
      "skip",
    ),
  );
  if (html.includes("Takes all of") || !html.includes("Takes some of rule 3")) {
    throw new Error(html);
  }
});

test("a rule name and a label cannot add markup", () => {
  const html = renderPolicyFlow(
    custom(
      [
        { name: "<img src=x>", when: { labels: ["<b>"] }, action: "skip" },
        { when: {}, action: "review" },
      ],
      "skip",
    ),
  );
  if (html.includes("<img") || html.includes("<b><b>")) throw new Error(html);
});
