/** Which earlier rules already take the pull requests a rule is about.
 *
 * The dashboard draws a policy as a flow and warns on a step that some, or all,
 * of its pull requests never reach. This answers that from the conditions
 * themselves instead of trying sample pull requests, so a policy with many
 * labels and branches costs no more than a small one. Pure, like
 * `review_policy.ts`, and checked against `evaluatePolicy` by its test. */
import {
  ASSOCIATIONS,
  type PolicyAction,
  type PolicyFacts,
  type ReviewPolicy,
  type RuleWhen,
} from "./review_policy.ts";

/** Stands for every branch no rule names. */
const OTHER_BRANCH = "another branch";

/** A set of pull requests, one dimension at a time. Flags are bit masks: 1 is
 * `false`, 2 is `true`. `lines` marks the allowed ranges between the bounds the
 * rules name. Each entry of `clauses` needs one of its labels, and `banned`
 * labels are absent. */
type Region = {
  association: number;
  fork: number;
  draft: number;
  bot: number;
  branches: string[];
  lines: boolean[];
  clauses: string[][];
  banned: string[];
};

/** First line count of each range between the bounds any rule names. */
function lineStarts(whens: RuleWhen[]): number[] {
  const starts = new Set([0]);
  for (const { changedLines } of whens) {
    if (changedLines?.min !== undefined) starts.add(changedLines.min);
    if (changedLines?.max !== undefined) starts.add(changedLines.max + 1);
  }
  return [...starts].sort((a, b) => a - b);
}

function everything(whens: RuleWhen[], starts: number[]): Region {
  const branches = new Set(whens.flatMap((w) => w.targetBranch ?? []));
  return {
    association: (1 << ASSOCIATIONS.length) - 1,
    fork: 3,
    draft: 3,
    bot: 3,
    branches: [...branches, OTHER_BRANCH],
    lines: starts.map(() => true),
    clauses: [],
    banned: [],
  };
}

function associationMask(names: string[]): number {
  return ASSOCIATIONS.reduce(
    (mask, name, bit) => (names.includes(name) ? mask | (1 << bit) : mask),
    0,
  );
}

function inRange(when: RuleWhen, start: number): boolean {
  const { min, max } = when.changedLines ?? {};
  return (
    (min === undefined || start >= min) && (max === undefined || start <= max)
  );
}

/** Whether any pull request is left in the region. */
function alive(region: Region): boolean {
  return (
    region.association !== 0 &&
    region.fork !== 0 &&
    region.draft !== 0 &&
    region.bot !== 0 &&
    region.branches.length > 0 &&
    region.lines.some(Boolean) &&
    region.clauses.every((clause) =>
      clause.some((label) => !region.banned.includes(label)),
    )
  );
}

/** The part of `region` that `when` matches. */
function inside(
  region: Region,
  when: RuleWhen,
  starts: number[],
): Region | null {
  const out = { ...region };
  if (when.association) out.association &= associationMask(when.association);
  for (const key of ["fork", "draft", "bot"] as const) {
    if (when[key] !== undefined) out[key] &= when[key] ? 2 : 1;
  }
  if (when.labels) {
    out.clauses = [...out.clauses, when.labels.map((l) => l.toLowerCase())];
  }
  if (when.targetBranch) {
    out.branches = out.branches.filter((b) => when.targetBranch!.includes(b));
  }
  if (when.changedLines) {
    out.lines = out.lines.map((on, i) => on && inRange(when, starts[i]!));
  }
  return alive(out) ? out : null;
}

/** The parts of `region` that `when` does not match, one for each condition a
 * pull request can fail. They may overlap. */
function outside(region: Region, when: RuleWhen, starts: number[]): Region[] {
  const out: Region[] = [];
  if (when.association) {
    const mask = associationMask(when.association);
    out.push({ ...region, association: region.association & ~mask });
  }
  for (const key of ["fork", "draft", "bot"] as const) {
    if (when[key] !== undefined) {
      out.push({ ...region, [key]: region[key] & (when[key] ? 1 : 2) });
    }
  }
  if (when.labels) {
    const labels = when.labels.map((l) => l.toLowerCase());
    out.push({ ...region, banned: [...region.banned, ...labels] });
  }
  if (when.targetBranch) {
    out.push({
      ...region,
      branches: region.branches.filter((b) => !when.targetBranch!.includes(b)),
    });
  }
  if (when.changedLines) {
    out.push({
      ...region,
      lines: region.lines.map((on, i) => on && !inRange(when, starts[i]!)),
    });
  }
  return out.filter(alive);
}

/** A part of `region` that none of `earlier` matches, or null when they take all
 * of it between them. */
function escape(
  region: Region,
  earlier: RuleWhen[],
  starts: number[],
): Region | null {
  // A rule that matches the whole region ends the search at once, instead of
  // after every way past the rules before it was tried.
  if (earlier.some((when) => outside(region, when, starts).length === 0)) {
    return null;
  }
  const [first, ...rest] = earlier;
  if (!first) return region;
  if (!inside(region, first, starts)) return escape(region, rest, starts);
  for (const part of outside(region, first, starts)) {
    const found = escape(part, rest, starts);
    if (found) return found;
  }
  return null;
}

/** The plainest pull request of a region: not a draft, not by a bot, not from a
 * fork, the most trusted author and as few labels as possible. */
function plainest(region: Region, starts: number[]): PolicyFacts {
  const labels: string[] = [];
  for (const clause of region.clauses) {
    if (clause.some((label) => labels.includes(label))) continue;
    labels.push(clause.find((label) => !region.banned.includes(label))!);
  }
  const range = region.lines.indexOf(true);
  const one = starts.findLastIndex((start) => start <= 1);
  return {
    association: ASSOCIATIONS.find((_, bit) => region.association & (1 << bit)),
    fork: (region.fork & 1) === 0,
    draft: (region.draft & 1) === 0,
    bot: (region.bot & 1) === 0,
    labels,
    targetBranch: region.branches[0],
    changedLines: region.lines[one] ? 1 : starts[range]!,
  };
}

export type Shadow = {
  /** No pull request ever reaches the step. */
  never: boolean;
  /** Earlier rules that decide pull requests this step is about, `rule` 1 based.
   * While the step can still be reached, only those with another result. */
  by: { rule: number; action: PolicyAction; example: PolicyFacts }[];
};

/** One entry for each rule, then one for the default. */
export function policyShadows(policy: ReviewPolicy): Shadow[] {
  const whens = policy.rules.map((rule) => rule.when);
  const starts = lineStarts(whens);
  const all = everything(whens, starts);
  return [...whens, {}].map((when, index) => {
    const own = inside(all, when, starts);
    const action = policy.rules[index]?.action ?? policy.default;
    const earlier = whens.slice(0, index);
    const never = !own || !escape(own, earlier, starts);
    const by: Shadow["by"] = [];
    earlier.forEach((other, j) => {
      const rule = policy.rules[j]!;
      if (!never && rule.action === action) return;
      const both = own && inside(own, other, starts);
      const found = both && escape(both, earlier.slice(0, j), starts);
      if (!found) return;
      by.push({
        rule: j + 1,
        action: rule.action,
        example: plainest(found, starts),
      });
    });
    return { never, by };
  });
}
