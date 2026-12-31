import { parseArgs } from "../../src/cli/args.ts";
import {
  loadReviewSystemPromptFlags,
  reviewSystemPromptLimitFor,
} from "../../src/cli/review_args.ts";
import { reposDir } from "../../src/config.ts";
import { GhClient } from "../../src/github/gh.ts";
import { average, scores } from "../core_v2/metrics.ts";
import { matchPairs, matchSpans } from "../core_v2/match.ts";
import type { ParsedFinding } from "../../src/pr/findings.ts";
import { readSuggestion, suggestionAnchor } from "../../src/pr/suggestion.ts";
import type { Json } from "../../src/types.ts";
import { judgeMatches } from "../core_v2/judge.ts";
import {
  ALLOW_SAME_JUDGE_FLAG,
  checkJudge,
  sameJudgeLine,
} from "../core_v2/judge_check.ts";
import {
  cloneDirFor,
  comaintainerRunner,
  ocrRunner,
} from "../core_v2/runners.ts";
import {
  checkLabel,
  formatSummary,
  resultSlug,
  summarizeRuns,
  summarySlug,
} from "./repeat.ts";
import {
  isNotFound,
  mkdir,
  readTextFile,
  stat,
  writeTextFile,
} from "../../src/util/runtime.ts";

// Ledger sourced from GroophyLifefor/heap-analysis (bench core v3, see
// plan.md in that repo's working tree -- gitignored, the answer key). Unlike
// swe-prbench/core_v2, gold here is not a human review comment: it is a
// defect we ourselves wrote in, hand-verified, and know the exact location
// and behavior of. Two differences from run.ts/run_rereview.ts, both from
// plan.md §11.2:
//   1. Jobs come from every ledger row, not from rows grouped by gold --
//      a control PR (defects: []) still gets reviewed, since without it
//      precision can't be measured at all.
//   2. A control PR is scored differently: any P0/P1/P2 finding on it is a
//      false positive by definition (there is nothing real to find). P3
//      findings are recorded but not counted, the tool is free to nitpick.
type LedgerDefect = {
  id: string;
  path: string;
  from_line: number;
  to_line: number;
  side: string;
  axis: string;
  class: string;
  quote: string;
  why: string;
};
type LedgerRow = {
  repo: string;
  pr: number;
  is_control: boolean;
  base_commit: string;
  head_commit: string;
  fix_commit: string | null;
  merge_commit: string;
  ref_before: string;
  defects: LedgerDefect[];
};

function flag(args: string[], name: string): string | undefined {
  return args
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
}

function intFlag(args: string[], name: string, fallback: number): number {
  const raw = flag(args, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--${name} must be an integer >= 1`);
  }
  return value;
}

async function mapPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker),
  );
}

const SEVERE = new Set(["P0", "P1", "P2"]);

const squash = (value: string) => value.replace(/\s+/g, " ").trim();

// suggested: findings that wrote a suggestion. valid: ones publish would keep
// (same checks against the same diff). matchesFix: valid, non-empty ones whose
// code appears, whitespace aside, in the file at the ledger's fix commit.
async function suggestionStats(
  client: GhClient,
  row: LedgerRow,
  findings: ParsedFinding[],
): Promise<{ suggested: number; valid: number; matchesFix: number }> {
  const suggested = findings.filter((f) => readSuggestion(f.excerpt));
  if (suggested.length === 0) return { suggested: 0, valid: 0, matchesFix: 0 };
  const compared = await client.request<Json>(
    `repos/${row.repo}/compare/${row.base_commit}...${row.head_commit}`,
  );
  const patches = new Map(
    ((compared.files as Json[] | undefined) ?? []).map((file) => [
      String(file.filename ?? ""),
      String(file.patch ?? ""),
    ]),
  );
  let valid = 0;
  let matchesFix = 0;
  for (const finding of suggested) {
    if (!suggestionAnchor(finding, patches.get(finding.path))) continue;
    valid++;
    const code = squash(readSuggestion(finding.excerpt)!.code);
    if (!row.fix_commit || code === "") continue;
    const file = await client
      .request<Json>(
        `repos/${row.repo}/contents/${finding.path}?ref=${row.fix_commit}`,
      )
      .catch(() => undefined);
    const base64 = String(file?.content ?? "").replaceAll("\n", "");
    const fixed = new TextDecoder().decode(
      Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
    );
    if (squash(fixed).includes(code)) matchesFix++;
  }
  return { suggested: suggested.length, valid, matchesFix };
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const repoFilter = flag(args, "repo");
const ledgerPath = flag(args, "ledger") ?? "benchmark/core_v3/ledger.json";
const reviewConcurrent = intFlag(args, "review-concurrent", 1);
const judgeModel = flag(args, "judge-model") ?? "openai/gpt-oss-120b";
const runnerName = flag(args, "runner") ?? "comaintainer";
if (runnerName !== "comaintainer" && runnerName !== "ocr") {
  throw new Error(`--runner must be comaintainer or ocr, got ${runnerName}`);
}
const ocrCloneRoot = flag(args, "ocr-clone") ?? "benchmark/core_v3/clones";
const ocrBin = flag(args, "ocr-bin") ?? "ocr";
const labelRaw = flag(args, "label");
const label = labelRaw === undefined ? undefined : checkLabel(labelRaw);
const systemPromptFile = flag(args, "system-prompt-file");
const runs = intFlag(args, "runs", 1);
const allowSameJudge = args.includes(ALLOW_SAME_JUDGE_FLAG);
const reviewFlags = args.filter(
  (arg) =>
    arg !== ALLOW_SAME_JUDGE_FLAG &&
    !arg.startsWith("--repo=") &&
    !arg.startsWith("--label=") &&
    !arg.startsWith("--system-prompt-file=") &&
    !arg.startsWith("--runs=") &&
    !arg.startsWith("--ledger=") &&
    !arg.startsWith("--review-concurrent=") &&
    !arg.startsWith("--judge-model=") &&
    !arg.startsWith("--runner=") &&
    !arg.startsWith("--ocr-clone=") &&
    !arg.startsWith("--ocr-bin="),
);
if (systemPromptFile !== undefined && runnerName === "ocr") {
  // ocr has no way to take our prompt, so the run would be measured without it
  // while the result file claimed otherwise.
  throw new Error("--system-prompt-file cannot be used with --runner=ocr");
}
if (systemPromptFile !== undefined && systemPromptFile.trim() === "") {
  // An empty path loads nothing, so the run would be measured without a
  // prompt while the result file claimed one.
  throw new Error("--system-prompt-file needs a path");
}
if (systemPromptFile !== undefined && label === undefined) {
  // Without a label the result names are the baseline's, so the run would
  // replace the baseline files.
  throw new Error(
    "--system-prompt-file needs --label so the baseline results are not overwritten",
  );
}
const runner =
  runnerName === "ocr" ? ocrRunner(ocrCloneRoot, ocrBin) : comaintainerRunner;

let ledger: { rows: LedgerRow[] };
try {
  ledger = JSON.parse(await readTextFile(ledgerPath));
} catch (error) {
  if (isNotFound(error)) {
    throw new Error(`Missing ${ledgerPath}. Build it first (see plan.md §9)`);
  }
  throw error;
}
if (ledger.rows.length === 0) throw new Error(`Empty ledger ${ledgerPath}`);

const selected = repoFilter
  ? ledger.rows.filter((row) => row.repo === repoFilter)
  : ledger.rows;
if (selected.length === 0) {
  throw new Error(`No rows in ${ledgerPath} for --repo=${repoFilter}`);
}
const repos = [...new Set(selected.map((row) => row.repo))].sort();

if (runnerName === "comaintainer") {
  // reviewPullRequest accepts either PR_REVIEW_GUIDE.md or SKILL.md (the
  // former short-circuits `guide = shortGuide || skill`) -- init only wrote
  // SKILL.md/CODEBASE.md for this repo, so both are checked, not just the
  // (unused here) PR_REVIEW_GUIDE.md name the older bench scripts check.
  for (const name of repos) {
    const hasGuide = await stat(
      `${reposDir()}/${name}/PR_REVIEW_GUIDE.md`,
    ).then(
      () => true,
      () => false,
    );
    const hasSkill = await stat(`${reposDir()}/${name}/SKILL.md`).then(
      () => true,
      () => false,
    );
    if (!hasGuide && !hasSkill) {
      throw new Error(
        `Missing ${reposDir()}/${name}/PR_REVIEW_GUIDE.md or SKILL.md. Init first (not timed, then archive per plan.md §11.1):\n  npm run init ${name} --max-pr-months=6 --max-commits=200 --log-time --env=.env`,
      );
    }
  }
} else {
  for (const name of repos) {
    const dir = cloneDirFor(ocrCloneRoot, name);
    try {
      await stat(`${dir}/.git`);
    } catch {
      throw new Error(
        `Missing clone ${dir}. Prepare it first (not timed):\n  git clone https://github.com/${name} ${dir}`,
      );
    }
  }
}

const client = new GhClient();
type CodegraphState =
  | "used"
  | "disabled"
  | "unavailable"
  | "failed"
  | "not_reported";
type Report = {
  repo: string;
  pr: number;
  isControl: boolean;
  axes: string[];
  gold: number;
  predicted: number;
  tp: number;
  fp: number;
  fn: number;
  /** Control-PR-only: severe (P0-P2) findings on a snapshot with nothing
   * wrong, each one a false positive by definition. Always 0 for a
   * defective row (those go through the usual matched fp instead). */
  controlFalsePositives: number;
  /** Control-PR-only: P3 findings, recorded but never scored. */
  niceToHaves: number;
  precision: number;
  recall: number;
  f1: number;
  ms: number;
  prepMs: number;
  timeKnown: boolean;
  /** What the review reached: codegraph tools in use, switched off by the
   * run, or asked for and not available. `failed` is a review that errored.
   * `not_reported` is a runner that does not say (ocr). */
  codegraphState: CodegraphState;
  tokensIn: number;
  tokensOut: number;
  tokens: number;
  cost: number;
  costKnown: boolean;
  suggested: number;
  validSuggestions: number;
  suggestionsMatchingFix: number;
};
type Detail = {
  repo: string;
  pr: number;
  isControl: boolean;
  ms: number;
  prepMs: number;
  tokensIn: number;
  tokensOut: number;
  tokens: number;
  cost: number;
  costKnown: boolean;
  review: string;
  predicted: ParsedFinding[];
  gold: {
    path: string;
    from: number;
    to: number;
    quote: string;
    why: string;
  }[];
  pairs: { predicted: number; gold: number }[];
  unmatchedPredicted: number[];
  unmatchedGold: number[];
};

console.log(
  `[bench-core-v3] ${selected.length} PRs across ${repos.length} repos (${repos.join(
    ", ",
  )}) · ${selected.filter((r) => !r.is_control).length} defective, ${
    selected.filter((r) => r.is_control).length
  } control · runner=${runnerName} · review-concurrent=${reviewConcurrent}`,
);
// The prompt file is read once per repository and checked against that
// repository's cap, the same way `review --system-prompt-file` does, so the
// benchmark measures what a real review would receive.
const baseByRepo = new Map(
  await Promise.all(
    repos.map(async (name) => {
      const options = await parseArgs(["review", name, "1", ...reviewFlags]);
      const prompt = await loadReviewSystemPromptFlags(
        { systemPromptFile },
        reviewSystemPromptLimitFor(name),
      );
      if (systemPromptFile !== undefined && !prompt.add?.trim()) {
        // A blank prompt adds nothing to the review.
        throw new Error(`--system-prompt-file: ${systemPromptFile} is empty`);
      }
      return [name, { ...options, reviewSystemPromptAdd: prompt.add }] as const;
    }),
  ),
);

// The judge must not be a model the review uses (judge_check.ts). ocr reviews
// with its own provider setup, not with these models.
const judge = checkJudge(
  judgeModel,
  runnerName === "comaintainer"
    ? [...baseByRepo.values()].map((options) => ({
        low: options.lowModel,
        high: options.highModel,
      }))
    : [],
  allowSameJudge,
);
const sameJudge = sameJudgeLine(judge);
if (sameJudge) console.log(`[bench-core-v3] ${sameJudge}`);

// Whether the run asked for codegraph. The review can still reach
// "unavailable", which the per-PR states and counts show.
const codegraphRequested = [...baseByRepo.values()].every(
  (options) => options.useCodegraph,
);

if (label || systemPromptFile || runs > 1) {
  console.log(
    `[bench-core-v3] label=${label ?? "(none)"} · system-prompt-file=${
      systemPromptFile ?? "(none)"
    } · runs=${runs} · codegraph=${codegraphRequested ? "on" : "off"}`,
  );
}

type RunOptions = Parameters<typeof runner>[1];
type ReviewResult = Awaited<ReturnType<typeof runner>>;
/** Tokens and money one row used. The judge call adds to the review's. */
type Spend = {
  tokensIn: number;
  tokensOut: number;
  cost: number;
  costKnown: boolean;
};
type Entry = { report: Report; detail: Detail };
type Reviewed = {
  result: ReviewResult;
  ms: number;
  prepMs: number;
  codegraphState: CodegraphState;
  spend: Spend;
};

/** The row's options, snapshot and gold list. */
function rowInputs(row: LedgerRow, base: Omit<RunOptions, "prNumber">) {
  const options = { ...base, prNumber: row.pr };
  const snapshot = {
    base: row.base_commit,
    commit: row.head_commit,
    before: row.ref_before,
  };
  const gold = row.defects.map((d) => ({
    path: d.path,
    from: d.from_line,
    to: d.to_line,
    quote: d.quote,
    why: d.why,
  }));
  const axes = row.defects.map((d) => d.axis);
  return { options, snapshot, gold, axes };
}
type RowInputs = ReturnType<typeof rowInputs>;

/** Runs the review and counts its time, tokens and cost. A review that throws
 * comes back as `error`. */
async function reviewRow(
  client: GhClient,
  inputs: RowInputs,
): Promise<Reviewed | { error: unknown; ms: number; spend: Spend }> {
  const started = performance.now();
  let result: ReviewResult;
  try {
    result = await runner(client, inputs.options, inputs.snapshot);
  } catch (error) {
    const ms = performance.now() - started;
    const spend = { tokensIn: 0, tokensOut: 0, cost: 0, costKnown: true };
    return { error, ms, spend };
  }
  const { tokensIn, tokensOut, cost, costKnown, prepMs } = result;
  return {
    result,
    ms: performance.now() - started - prepMs,
    prepMs,
    codegraphState: result.codegraphState ?? "not_reported",
    spend: { tokensIn, tokensOut, cost, costKnown },
  };
}

/** The spend fields of a report or detail entry, in the order they are written. */
function spendFields({ tokensIn, tokensOut, cost, costKnown }: Spend) {
  return {
    tokensIn,
    tokensOut,
    tokens: tokensIn + tokensOut,
    cost,
    costKnown,
  };
}

function timing(ms: number, prepMs: number): string {
  return `${(ms / 1000).toFixed(1)}s (+${(prepMs / 1000).toFixed(1)}s prep)`;
}

/** The entries and log line of a review that errored. */
function failedEntry(
  row: LedgerRow,
  { gold, axes }: RowInputs,
  { error, ms, spend }: { error: unknown; ms: number; spend: Spend },
): Entry {
  console.log(`${row.repo}#${row.pr}  FAILED  ${String(error)}`);
  const report: Report = {
    repo: row.repo,
    pr: row.pr,
    isControl: row.is_control,
    axes,
    gold: gold.length,
    predicted: 0,
    tp: 0,
    fp: 0,
    fn: gold.length,
    controlFalsePositives: 0,
    niceToHaves: 0,
    precision: 0,
    recall: 0,
    f1: 0,
    ms,
    prepMs: 0,
    timeKnown: false,
    codegraphState: "failed",
    ...spendFields(spend),
    suggested: 0,
    validSuggestions: 0,
    suggestionsMatchingFix: 0,
  };
  const detail: Detail = {
    repo: row.repo,
    pr: row.pr,
    isControl: row.is_control,
    ms,
    prepMs: 0,
    ...spendFields(spend),
    review: `ERROR: ${String(error)}`,
    predicted: [],
    gold,
    pairs: [],
    unmatchedPredicted: [],
    unmatchedGold: gold.map((_, i) => i),
  };
  return { report, detail };
}

/** The suggestion counts of a report. A failure to read them counts as none. */
async function suggestionFields(
  client: GhClient,
  row: LedgerRow,
  predicted: ParsedFinding[],
) {
  const suggestions = await suggestionStats(client, row, predicted).catch(
    (error) => {
      console.log(`${row.repo}#${row.pr}  suggestion stats failed  ${error}`);
      return { suggested: 0, valid: 0, matchesFix: 0 };
    },
  );
  return {
    suggested: suggestions.suggested,
    validSuggestions: suggestions.valid,
    suggestionsMatchingFix: suggestions.matchesFix,
  };
}
type SuggestionFields = Awaited<ReturnType<typeof suggestionFields>>;

/** A control row: every severe finding is a false positive. */
function controlEntry(
  row: LedgerRow,
  { axes }: RowInputs,
  { result, ms, prepMs, codegraphState, spend }: Reviewed,
  suggestions: SuggestionFields,
): Entry {
  const predicted = result.findings;
  const severe = predicted.filter((f) => f.severity && SEVERE.has(f.severity));
  const nice = predicted.filter((f) => f.severity === "P3");
  const report: Report = {
    repo: row.repo,
    pr: row.pr,
    isControl: true,
    axes,
    gold: 0,
    predicted: predicted.length,
    tp: 0,
    fp: 0,
    fn: 0,
    controlFalsePositives: severe.length,
    niceToHaves: nice.length,
    precision: 0,
    recall: 0,
    f1: 0,
    ms,
    prepMs,
    timeKnown: true,
    codegraphState,
    ...spendFields(spend),
    ...suggestions,
  };
  const detail: Detail = {
    repo: row.repo,
    pr: row.pr,
    isControl: true,
    ms,
    prepMs,
    ...spendFields(spend),
    review: result.text,
    predicted,
    gold: [],
    pairs: [],
    unmatchedPredicted: predicted.map((_, i) => i),
    unmatchedGold: [],
  };
  console.log(
    `${row.repo}#${row.pr}  CONTROL  severeFP=${severe.length} nice=${nice.length}  ${timing(ms, prepMs)}`,
  );
  return { report, detail };
}

/** Matches findings to gold defects by line, then asks the judge about the
 * leftovers. The judge's usage is added to `spend`. */
async function matchGold(
  { options, gold }: RowInputs,
  predicted: ParsedFinding[],
  spend: Spend,
) {
  const pairs = matchPairs(predicted, gold);
  const matchedPredicted = new Set(pairs.map((p) => p.predicted));
  const matchedGold = new Set(pairs.map((p) => p.gold));
  const leftoverPredicted = predicted
    .map((_, i) => i)
    .filter((i) => !matchedPredicted.has(i));
  const leftoverGold = gold.map((_, i) => i).filter((i) => !matchedGold.has(i));
  if (options.aiToken) {
    const semanticPairs = await judgeMatches(
      options.aiToken,
      judgeModel,
      predicted,
      gold,
      leftoverPredicted,
      leftoverGold,
      async (usage) => {
        spend.tokensIn += usage.tokensIn;
        spend.tokensOut += usage.tokensOut;
        if (usage.cost === undefined) spend.costKnown = false;
        else spend.cost += usage.cost;
      },
    );
    for (const pair of semanticPairs) {
      pairs.push(pair);
      matchedPredicted.add(pair.predicted);
      matchedGold.add(pair.gold);
    }
  }
  return { pairs, matchedPredicted, matchedGold };
}
type Matches = Awaited<ReturnType<typeof matchGold>>;

/** The entries and log line of a defective row that was reviewed. */
function defectiveEntry(
  row: LedgerRow,
  { gold, axes }: RowInputs,
  { result, ms, prepMs, codegraphState, spend }: Reviewed,
  suggestions: SuggestionFields,
  { pairs, matchedPredicted, matchedGold }: Matches,
): Entry {
  const predicted = result.findings;
  const counts = matchSpans(predicted, gold, pairs);
  const report: Report = {
    repo: row.repo,
    pr: row.pr,
    isControl: false,
    axes,
    gold: gold.length,
    predicted: predicted.length,
    ...counts,
    controlFalsePositives: 0,
    niceToHaves: 0,
    ...scores(counts),
    ms,
    prepMs,
    timeKnown: true,
    codegraphState,
    ...spendFields(spend),
    ...suggestions,
  };
  const detail: Detail = {
    repo: row.repo,
    pr: row.pr,
    isControl: false,
    ms,
    prepMs,
    ...spendFields(spend),
    review: result.text,
    predicted,
    gold,
    pairs,
    unmatchedPredicted: predicted
      .map((_, i) => i)
      .filter((i) => !matchedPredicted.has(i)),
    unmatchedGold: gold.map((_, i) => i).filter((i) => !matchedGold.has(i)),
  };
  console.log(
    `${row.repo}#${row.pr}  tp=${counts.tp} fp=${counts.fp} fn=${counts.fn}  predicted=${predicted.length}/${gold.length} gold  ${timing(ms, prepMs)}`,
  );
  return { report, detail };
}

/** Everything one ledger row goes through. */
async function runRow(client: GhClient, row: LedgerRow): Promise<Entry> {
  const inputs = rowInputs(row, baseByRepo.get(row.repo)!);
  const review = await reviewRow(client, inputs);
  if ("error" in review) return failedEntry(row, inputs, review);
  const predicted = review.result.findings;
  const suggestions = await suggestionFields(client, row, predicted);
  if (row.is_control) return controlEntry(row, inputs, review, suggestions);
  const matches = await matchGold(inputs, predicted, review.spend);
  return defectiveEntry(row, inputs, review, suggestions, matches);
}

/** Pools tp, fp and fn over the run. */
function poolTotals(reports: Report[]) {
  // Precision/recall/F1 pool every finding across all 30 reviewed PRs, not
  // just the 14 with gold (plan.md K2: a severe finding on a control PR is a
  // false positive, full stop, meant to feed the same precision this does).
  // tp/fn only ever come from defective PRs (a control PR has no gold to
  // match or miss). Fp comes from both: an unmatched finding on a defective
  // PR, or any severe finding on a *successfully reviewed* control PR.
  const totals = reports.reduce(
    (sum, row) => {
      if (row.isControl) {
        if (!row.timeKnown) return sum; // excluded, not "0 fp"
        return { ...sum, fp: sum.fp + row.controlFalsePositives };
      }
      return { tp: sum.tp + row.tp, fp: sum.fp + row.fp, fn: sum.fn + row.fn };
    },
    { tp: 0, fp: 0, fn: 0 },
  );
  return totals;
}

function recallPerAxis(defectiveReports: Report[]) {
  // Per-axis recall (plan.md §11.3): the headline number for each axis is
  // what it costs to argue for the architecture behind it (diff_local = base
  // review, repo_wide = codegraph, convention = CODEBASE.md, history =
  // PR_REVIEW_GUIDE.md).
  const axisTotals = new Map<string, { tp: number; fn: number }>();
  for (const row of defectiveReports) {
    for (const axis of row.axes) {
      const acc = axisTotals.get(axis) ?? { tp: 0, fn: 0 };
      // A row currently carries exactly one defect, so the row's own tp/fn
      // attributes to that one axis directly.
      acc.tp += row.tp;
      acc.fn += row.fn;
      axisTotals.set(axis, acc);
    }
  }
  const perAxis = [...axisTotals.entries()].map(([axis, counts]) => ({
    axis,
    ...counts,
    recall:
      counts.tp + counts.fn === 0 ? 0 : counts.tp / (counts.tp + counts.fn),
  }));

  return perAxis;
}

/** The result file of one run. */
function buildResult(run: number, reports: Report[]) {
  const defectiveReports = reports.filter((r) => !r.isControl);
  // A review that errored (timeKnown: false) produced no findings and no
  // signal either way -- a control row here must not silently count as "0
  // severe findings, so clean", it has to be excluded from scoring entirely,
  // same as a failed defective row already drops out of the *rate* (though
  // not the *count*: its full gold still lands in fn, an honest miss, which
  // a failed control row has no equivalent of since it has no gold).
  const controlReports = reports.filter((r) => r.isControl);
  const scoredControlReports = controlReports.filter((r) => r.timeKnown);
  const failedControlReports =
    controlReports.length - scoredControlReports.length;

  const totals = poolTotals(reports);
  const { f1, precision, recall } = scores(totals);
  const perAxis = recallPerAxis(defectiveReports);

  const controlFalsePositiveTotal = scoredControlReports.reduce(
    (sum, r) => sum + r.controlFalsePositives,
    0,
  );
  const controlNiceTotal = scoredControlReports.reduce(
    (sum, r) => sum + r.niceToHaves,
    0,
  );
  const controlFalsePositiveRate =
    scoredControlReports.length === 0
      ? 0
      : controlFalsePositiveTotal / scoredControlReports.length;

  const suggestionTotals = {
    suggested: reports.reduce((sum, r) => sum + r.suggested, 0),
    valid: reports.reduce((sum, r) => sum + r.validSuggestions, 0),
    matchesFix: reports.reduce((sum, r) => sum + r.suggestionsMatchingFix, 0),
    onControlPrs: controlReports.reduce((sum, r) => sum + r.suggested, 0),
  };

  const costKnown = reports.every((row) => row.costKnown);
  const totalCost = reports.reduce((sum, row) => sum + row.cost, 0);

  const countState = (state: CodegraphState) =>
    reports.filter((r) => r.codegraphState === state).length;
  const result = {
    repos,
    runner: runnerName,
    gold: "bench core v3: seeded, hand-verified defects (GroophyLifefor/heap-analysis), half the PRs are clean controls",
    label: label ?? null,
    systemPromptFile: systemPromptFile ?? null,
    run,
    runs,
    judgeModel: judge.judgeModel,
    lowModel: judge.lowModel,
    highModel: judge.highModel,
    judgeSameAsReviewer: judge.judgeSameAsReviewer,
    prs: reports.length,
    defectivePrs: defectiveReports.length,
    controlPrs: controlReports.length,
    failedControlPrs: failedControlReports,
    failedDefectivePrs: defectiveReports.filter((r) => !r.timeKnown).length,
    codegraphRequested,
    codegraphUsedPrs: countState("used"),
    codegraphDisabledPrs: countState("disabled"),
    codegraphUnavailablePrs: countState("unavailable"),
    f1,
    precision,
    recall,
    tp: totals.tp,
    fp: totals.fp,
    fn: totals.fn,
    perAxis,
    controlFalsePositiveTotal,
    controlFalsePositiveRate,
    controlNiceToHaveTotal: controlNiceTotal,
    suggestions: suggestionTotals,
    avgTimeMs: average(reports.filter((r) => r.timeKnown).map((r) => r.ms)),
    avgPrepMs: average(reports.filter((r) => r.timeKnown).map((r) => r.prepMs)),
    avgTokensIn: average(reports.map((r) => r.tokensIn)),
    avgTokensOut: average(reports.map((r) => r.tokensOut)),
    avgTokens: average(reports.map((r) => r.tokens)),
    avgCost: average(reports.map((r) => r.cost)),
    totalCost,
    costKnown,
    reports,
  };
  return result;
}
type Result = ReturnType<typeof buildResult>;

/** The summary on the console. */
function printResult(result: Result) {
  console.log("");
  if (sameJudge) console.log(sameJudge);
  console.log(
    `ALL ${result.prs} PRs (${result.defectivePrs} defective + ${result.controlPrs} control)  F1=${result.f1.toFixed(
      3,
    )}  P=${result.precision.toFixed(3)}  R=${result.recall.toFixed(
      3,
    )}  tp=${result.tp} fp=${result.fp} fn=${result.fn}  (fp pools defective mismatches and control severe findings)`,
  );
  for (const row of result.perAxis) {
    console.log(
      `  axis=${row.axis}  recall=${row.recall.toFixed(3)}  tp=${row.tp} fn=${row.fn}`,
    );
  }
  console.log(
    `CONTROL (${result.controlPrs - result.failedControlPrs}/${result.controlPrs} PRs reviewed${
      result.failedControlPrs > 0
        ? `, ${result.failedControlPrs} failed and excluded`
        : ""
    })  severeFalsePositives=${result.controlFalsePositiveTotal} (${result.controlFalsePositiveRate.toFixed(
      2,
    )}/PR)  niceToHaves=${result.controlNiceToHaveTotal}`,
  );
  console.log(
    `SUGGESTIONS  suggested=${result.suggestions.suggested} valid=${result.suggestions.valid} matchesFix=${result.suggestions.matchesFix} onControlPrs=${result.suggestions.onControlPrs}`,
  );
  console.log(
    `avgTime=${(result.avgTimeMs / 1000).toFixed(1)}s (+${(
      result.avgPrepMs / 1000
    ).toFixed(
      1,
    )}s prep)  avgTok(in/out/total)=${result.avgTokensIn.toFixed(0)}/${result.avgTokensOut.toFixed(
      0,
    )}/${result.avgTokens.toFixed(0)}  avgCost=$${
      result.costKnown ? result.avgCost.toFixed(4) : "unknown"
    }  totalCost=$${result.costKnown ? result.totalCost.toFixed(4) : "unknown"}`,
  );
}

/** Writes the result, the detail file and one review per row. */
async function writeResult(run: number, result: Result, details: Detail[]) {
  await mkdir("benchmark/core_v3/results", { recursive: true });
  const baseSlug = repoFilter
    ? `${repoFilter.replace("/", "-")}-${runnerName}`
    : `core-v3-${runnerName}`;
  const slug = resultSlug(baseSlug, label, run, runs);
  const out = `benchmark/core_v3/results/${slug}.json`;
  await writeTextFile(out, `${JSON.stringify(result, null, 2)}\n`);
  details.sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);
  const detailDir = `benchmark/core_v3/results/${slug}`;
  await mkdir(detailDir, { recursive: true });
  await writeTextFile(
    `${detailDir}/detail.json`,
    `${JSON.stringify({ repos, ...scores(result), details }, null, 2)}\n`,
  );
  for (const item of details) {
    await writeTextFile(
      `${detailDir}/${item.repo.replace("/", "-")}-${item.pr}.md`,
      item.review,
    );
  }
  console.log(`wrote ${out}`);
  console.log(
    `wrote ${detailDir}/detail.json and ${details.length} review .md files`,
  );
  return baseSlug;
}

/** One full pass over the ledger. `run` is 1-based. */
async function runOnce(run: number) {
  const reports: Report[] = [];
  const details: Detail[] = [];

  await mapPool(selected, reviewConcurrent, async (row) => {
    const { report, detail } = await runRow(client, row);
    reports.push(report);
    details.push(detail);
  });
  reports.sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);

  const result = buildResult(run, reports);
  printResult(result);
  const baseSlug = await writeResult(run, result, details);
  return { result, baseSlug };
}

const finished = [];
for (let run = 1; run <= runs; run++) {
  if (runs > 1) console.log(`\n[bench-core-v3] run ${run} of ${runs}`);
  finished.push(await runOnce(run));
}
if (runs > 1) {
  const summary = summarizeRuns(finished.map((item) => item.result));
  console.log("");
  if (sameJudge) console.log(sameJudge);
  console.log(formatSummary(summary, runs));
  const out = `benchmark/core_v3/results/${summarySlug(finished[0].baseSlug, label)}.json`;
  await writeTextFile(
    out,
    `${JSON.stringify(
      {
        label: label ?? null,
        systemPromptFile: systemPromptFile ?? null,
        runs,
        judgeModel: judge.judgeModel,
        lowModel: judge.lowModel,
        highModel: judge.highModel,
        judgeSameAsReviewer: judge.judgeSameAsReviewer,
        summary,
        perRun: finished.map((item) => item.result),
      },
      null,
      2,
    )}\n`,
  );
  console.log(`wrote ${out}`);
}
