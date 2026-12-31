/** The text `co-maintainer probe` prints: research, the init estimate with
 * an optional faster option, the review estimate, and the commands to run.
 * Colors are only used on a terminal that wants them. */
import { costReason, type Estimate } from "../ai/estimate.ts";
import type { ReviewCost } from "../ai/review_estimate.ts";
import type { ProbePlan } from "./probe.ts";
import type { InitOption, ProbeEstimate } from "./probe_estimate.ts";

export type RenderInput = {
  repo: string;
  plan: ProbePlan;
  estimate: ProbeEstimate;
  ai: string;
  commitWatch?: { app: "on" | "off"; branch: string | null };
  /** The limits the user passed or configured. Probe measures the whole
   * history and recommends its own windows, so these are shown beside them. */
  given?: { maxPrMonths?: number; maxCommits?: number };
  color: boolean;
};

/** Colors on a terminal, off with `NO_COLOR`, in CI and when piped. */
export function wantsColor(
  isTty: boolean,
  env: (name: string) => string | undefined,
): boolean {
  if (!isTty) return false;
  if (env("NO_COLOR") !== undefined && env("NO_COLOR") !== "") return false;
  if (env("CI") !== undefined && env("CI") !== "" && env("CI") !== "false") {
    return false;
  }
  return true;
}

type Paint = (text: string) => string;

function painter(color: boolean) {
  const code =
    (...codes: number[]): Paint =>
    (text) =>
      color
        ? `${codes.map((value) => `\x1b[${value}m`).join("")}${text}\x1b[0m`
        : text;
  return {
    bold: code(1),
    dim: code(2),
    head: code(1, 97),
    green: code(32),
    boldGreen: code(1, 32),
    cyan: code(36),
    boldCyan: code(1, 36),
    yellow: code(33),
    blue: code(94),
    boldBlue: code(1, 94),
  };
}

/** `1h 25m`, `25m`, `40s`. */
export function duration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function durationRange([low, high]: [number, number]): string {
  const a = duration(low);
  const b = duration(high);
  return a === b ? a : `${a}-${b}`;
}

/** Dollars with cents, or four places under ten cents. */
export function money(usd: number): string {
  return `$${usd >= 0.1 ? usd.toFixed(2) : usd.toFixed(4)}`;
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");

function windowLabel(option: InitOption): string {
  const months = option.maxPrMonths
    ? `${option.maxPrMonths} months`
    : "all months";
  return option.commits > 0 ? `${months} · ${option.commits} commits` : months;
}

export function renderProbe(input: RenderInput): string {
  const p = painter(input.color);
  const { plan, estimate } = input;
  const reason = costReason(
    input.ai,
    estimate.pricesUnavailable,
    !estimate.modelsMissing,
  );
  return [
    ...researchSection(plan, estimate, input.given, p),
    ...initEstimateSection(estimate, reason, p),
    ...reviewEstimateSection(plan, estimate, reason, p),
    ...commitWatchSection(input.commitWatch, p),
    ...commandsSection(input.repo, estimate, p),
  ].join("\n");
}

/** What the probe read: pull requests, commits, the windows and why. */
function researchSection(
  plan: ProbePlan,
  estimate: ProbeEstimate,
  given: RenderInput["given"],
  p: ReturnType<typeof painter>,
): string[] {
  const { analysis } = plan;
  const lines: string[] = [];
  const months = analysis.maxPrMonths;
  const inWindow = estimate.recommended.pullRequests;
  lines.push(p.head("research"));
  lines.push(
    `  ${p.dim("PRs")} ${p.bold(String(analysis.report.pullRequests ?? 0))}` +
      (months
        ? ` ${p.dim("· in window")} ${p.bold(String(inWindow))} ${p.dim(
            `(updated in the last ${months} months)`,
          )}`
        : "") +
      ` ${p.dim(`· sampled ${analysis.report.sampledPullRequests ?? 0}`)}`,
  );
  lines.push(
    `  ${p.dim("commits")} ${p.bold(String(analysis.report.commits ?? 0))} ${p.dim(
      "· useful",
    )} ${p.bold(
      `${analysis.report.usefulCommitsEstimated ? "~" : ""}${analysis.report.usefulCommits ?? 0}`,
    )}${
      analysis.report.usefulCommitsEstimated
        ? ` ${p.dim(
            `(estimate from the newest ${analysis.report.sampledCommits} commits)`,
          )}`
        : ""
    }`,
  );
  lines.push(
    `  ${p.dim(
      `windows: PR months=${months ?? "all"} · commits=${
        analysis.maxCommits ?? "all"
      } · diff lines=${analysis.maxPullRequestChangeLines ?? "all"}`,
    )}`,
  );
  const limits = givenLimitsLine(given, analysis);
  if (limits) lines.push(`  ${p.dim(limits)}`);
  for (const why of analysis.reasons) lines.push(`  - ${why}`);
  return lines;
}

/** One init option: its windows, time, GitHub calls and cost. `reason` says
 * why there is no dollar figure. */
function initOptionLines(
  mark: string,
  item: InitOption,
  note: string,
  costNote: string,
  own: ProbeEstimate["own"],
  reason: string,
  p: ReturnType<typeof painter>,
): string[] {
  return [
    `  ${mark}  ${p.blue(windowLabel(item))}${note ? `  ${note}` : ""}`,
    `    ${p.dim("time    ")}${p.bold(durationRange(item.seconds))}  ${bottleneckNote(
      item,
      p,
    )}`,
    `    ${p.dim("github  ")}${githubLine(item, p, own)}`,
    `    ${p.dim("cost    ")}${
      item.ai.usd
        ? `${p.bold(`${money(item.ai.usd[0])}-${money(item.ai.usd[1])}`)} ${p.dim(
            `· ${costNote}`,
          )}`
        : p.yellow(reason)
    }`,
  ];
}

/** The recommended init and, when there is one, the faster one. */
function initEstimateSection(
  estimate: ProbeEstimate,
  reason: string,
  p: ReturnType<typeof painter>,
): string[] {
  const rec = estimate.recommended;
  const lines = [
    "",
    p.head("init estimate"),
    "",
    ...initOptionLines(
      p.boldGreen("● recommended"),
      rec,
      "",
      `${count(rec.ai.extract)} extract + ${count(rec.ai.synth)} synth jobs`,
      estimate.own,
      reason,
      p,
    ),
  ];
  const fast = estimate.faster;
  if (fast) {
    const fits = fast.seconds[1] <= 30 * 60;
    lines.push(
      "",
      ...initOptionLines(
        `${p.boldCyan("◆ faster")}     `,
        fast,
        fits
          ? p.green("fits in 30 minutes")
          : p.yellow(`still about ${duration(fast.seconds[1])}`),
        `learns from ${fast.maxPrMonths} months of review history instead of ${
          rec.maxPrMonths ?? "all"
        }`,
        estimate.own,
        reason,
        p,
      ),
    );
  }
  return lines;
}

/** The cost of one review, then the basis of all the figures above. */
function reviewEstimateSection(
  plan: ProbePlan,
  estimate: ProbeEstimate,
  reason: string,
  p: ReturnType<typeof painter>,
): string[] {
  const lines = [""];
  const review = estimate.review;
  if (!review) {
    lines.push(
      `${p.head("review estimate")}  ${p.dim(
        `not enough recent pull requests to estimate (${plan.reviewSample.length} found)`,
      )}`,
    );
  } else {
    lines.push(
      `${p.head("review estimate")}  ${p.dim(
        `per pull request, from ${review.sampled} of the 30 most recently updated, bots and drafts left out`,
      )}`,
    );
    if (review.median.usd === undefined) {
      lines.push(`    ${p.yellow(reason)}`);
    } else {
      lines.push(`    ${p.dim("median  ")}${reviewLine(review.median, p)}`);
      lines.push(`    ${p.dim("highest ")}${reviewLine(review.highest, p)}`);
    }
  }
  lines.push("");
  lines.push(
    `  ${p.dim(`basis: ${basisText(estimate.recommended.ai.basis)}, an estimate, not a bill`)}`,
  );
  return lines;
}

/** Whether pushes are watched. Nothing when the caller does not know. */
function commitWatchSection(
  watch: RenderInput["commitWatch"],
  p: ReturnType<typeof painter>,
): string[] {
  if (!watch) return [];
  return [
    "",
    `${p.head("commit watch")}   ${
      watch.app === "on" ? "✓ App (push event on)" : "○ App (push event off)"
    }   ${watch.branch ?? ""}`.trimEnd(),
  ];
}

/** The commands to run, and what running them does. */
function commandsSection(
  repo: string,
  estimate: ProbeEstimate,
  p: ReturnType<typeof painter>,
): string[] {
  const rec = estimate.recommended;
  const fast = estimate.faster;
  const lines = [
    "",
    p.head(fast ? "run one" : "run"),
    `  ${p.green("● recommended")}`,
    `       ${command(repo, rec, p)}`,
  ];
  if (fast) {
    lines.push("", `  ${p.cyan("◆ faster")}`);
    lines.push(`       ${command(repo, fast, p)}`);
  }
  lines.push(
    "",
    `  ${p.dim(
      `or run the recommended one now: co-maintainer probe ${repo} --run`,
    )}`,
    `  ${p.yellow(runWarning(estimate.modelsMissing))}`,
    `  ${p.dim("Probe only reads. It does not write guides.")}`,
  );
  return lines;
}

/** The basis label the text and the JSON both carry: `--json` has the
 * `basis` field with the same word, so one reads what the other says. */
export function basisText(basis: Estimate["basis"]): string {
  return basis === "history"
    ? "history (this repository's recorded jobs)"
    : "calibration (typical job sizes measured on a sample repository)";
}

/** `--run` starts init, which spends AI credits. Said next to the flag so the
 * cost is not a surprise, and without a model pair there is no figure above. */
function runWarning(modelsMissing: boolean): string {
  return modelsMissing
    ? "--run starts init and spends AI credits. No cost estimate is shown above: add --ai=openrouter --token=<openrouter-key> --low-model=<id> --high-model=<id> to see it first."
    : "--run starts init and spends AI credits, about the cost estimate above.";
}

/** Names the limits the user gave when the probe recommends other windows, so
 * they do not look ignored. Empty when nothing was given or they match. */
function givenLimitsLine(
  given: RenderInput["given"],
  analysis: { maxPrMonths?: number; maxCommits?: number },
): string {
  if (!given) return "";
  const parts: string[] = [];
  if (given.maxPrMonths !== undefined) {
    parts.push(`--max-pr-months=${given.maxPrMonths}`);
  }
  if (given.maxCommits !== undefined) {
    parts.push(`--max-commits=${given.maxCommits}`);
  }
  if (parts.length === 0) return "";
  const same =
    (given.maxPrMonths === undefined ||
      given.maxPrMonths === analysis.maxPrMonths) &&
    (given.maxCommits === undefined ||
      given.maxCommits === analysis.maxCommits);
  if (same) return "";
  return `you set ${parts.join(" ")}. probe reads the whole history and recommends the windows above. Pass yours to init to keep them.`;
}

function bottleneckNote(
  item: InitOption,
  p: ReturnType<typeof painter>,
): string {
  if (item.bottleneck === "close") {
    return p.yellow("GitHub time and AI time are close");
  }
  if (item.bottleneck === "ai") return p.dim("AI time decides");
  return item.github.quotaWaitSeconds > 0
    ? p.yellow("the GitHub hourly limit decides")
    : p.dim("GitHub time decides");
}

/** What the probe itself spent, so a user near the limit can add it to the
 * init calls. REST is the part `gh api rate_limit` counts as `used`. */
function ownCallsNote(own: ProbeEstimate["own"]): string {
  const total = own.rest + own.graphql;
  return `the probe itself made ${count(total)} calls (${count(own.rest)} REST, ${count(own.graphql)} GraphQL)`;
}

function githubLine(
  item: InitOption,
  p: ReturnType<typeof painter>,
  own: ProbeEstimate["own"],
): string {
  const calls = p.bold(`${count(item.github.calls)} calls`);
  const note = p.dim(` · ${ownCallsNote(own)}`);
  return `${githubQuotaLine(item, p, calls)}${note}`;
}

function githubQuotaLine(
  item: InitOption,
  p: ReturnType<typeof painter>,
  calls: string,
): string {
  const quota = item.github.quota;
  if (!quota) return calls;
  if (item.github.quotaWaitSeconds > 0) {
    return `${calls} ${p.yellow(
      `· waits about ${duration(item.github.quotaWaitSeconds)} for the hourly limit of ${count(
        quota.limit,
      )}`,
    )}`;
  }
  if (item.github.calls > quota.remaining) {
    return `${calls} ${p.dim(
      `· stays under ${count(quota.limit)} per hour as it runs`,
    )}`;
  }
  return `${calls} ${p.dim(
    `· fits in this hour's quota (${count(quota.remaining)} left)`,
  )}`;
}

function reviewLine(cost: ReviewCost, p: ReturnType<typeof painter>): string {
  const summarized =
    cost.summarized > 0
      ? `, ${cost.summarized} ${cost.summarized === 1 ? "file" : "files"} summarized`
      : "";
  return `${p.bold(money(cost.usd ?? 0))} ${p.dim(
    `· ${count(cost.changedLines)} changed lines${summarized}`,
  )}`;
}

/** The whole command, the shared flags dim and the window flags bold, so
 * the part that differs between the options stands out. */
function command(
  repo: string,
  item: InitOption,
  p: ReturnType<typeof painter>,
): string {
  const windowFlag = (flag: string) =>
    flag.startsWith("--max-pr-months=") || flag.startsWith("--max-commits=");
  const base = ["co-maintainer", "init", repo]
    .concat(item.recommendation.filter((flag) => !windowFlag(flag)))
    .join(" ");
  const window = item.recommendation.filter(windowFlag).join(" ");
  return window ? `${p.dim(base)} ${p.boldBlue(window)}` : p.dim(base);
}

/** The same estimate as plain sentences, for the dashboard's Add repository
 * preview, so it says what the CLI says. */
export type EstimateSummaryOption = {
  label: string;
  time: string;
  github: string;
  cost: string;
  command: string;
};

export type EstimateSummary = {
  recommended: EstimateSummaryOption;
  faster?: EstimateSummaryOption & { fits: boolean };
  review: string;
  basis: string;
};

export function estimateSummary(
  repo: string,
  estimate: ProbeEstimate,
  ai: string,
): EstimateSummary {
  const p = painter(false);
  const reason = costReason(
    ai,
    estimate.pricesUnavailable,
    !estimate.modelsMissing,
  );
  const option = (item: InitOption, costNote: string) => ({
    label: windowLabel(item),
    time: `${durationRange(item.seconds)}, ${bottleneckNote(item, p)}`,
    github: githubLine(item, p, estimate.own),
    cost: item.ai.usd
      ? `${money(item.ai.usd[0])}-${money(item.ai.usd[1])} · ${costNote}`
      : reason,
    command: command(repo, item, p),
  });
  const rec = estimate.recommended;
  const fast = estimate.faster;
  const review = estimate.review;
  return {
    recommended: option(
      rec,
      `${count(rec.ai.extract)} extract + ${count(rec.ai.synth)} synth jobs`,
    ),
    ...(fast
      ? {
          faster: {
            ...option(
              fast,
              `learns from ${fast.maxPrMonths} months of review history instead of ${
                rec.maxPrMonths ?? "all"
              }`,
            ),
            fits: fast.seconds[1] <= 30 * 60,
          },
        }
      : {}),
    review: !review
      ? "not enough recent pull requests to estimate"
      : review.median.usd === undefined
        ? reason
        : `median ${reviewLine(review.median, p)}, highest ${reviewLine(
            review.highest,
            p,
          )}, per pull request from ${review.sampled} of the 30 most recently updated, bots and drafts left out`,
    basis: `${basisText(rec.ai.basis)}, an estimate, not a bill`,
  };
}
