import { seesCost } from "../../util/repo_scope.ts";
import { logsFor } from "../../services/cost_visibility.ts";
import { allows, allowsPage } from "../allows.ts";
import { aiCostForJob } from "../../store/ai_costs.ts";
import {
  escapeHtml,
  html,
  layout,
  money,
  skSlot,
  text,
  when,
} from "./layout.ts";
import { icon } from "./ui.ts";
import {
  type DsTone,
  dsBadge,
  dsCard,
  dsDl,
  dsHead,
  dsNotice,
  dsPage,
  dsStat,
  dsStats,
} from "./ds.ts";
import { cancelReasonText, jobKindText } from "./activity_words.ts";
import { readConfig, resolveAppPrivateKey } from "../../config.ts";
import { getLogsSince } from "../../services/jobs.ts";
import { modelOf } from "../../services/activity_actions.ts";
import { type JobWarning, jobWarnings } from "../../services/job_warnings.ts";
import {
  listRateLimitWaits,
  summarizeRateLimitWaits,
} from "../../services/rate_limit.ts";
import { getReviewByJobId } from "../../store/reviews.ts";
import {
  rateLimitWaitDetails,
  rateLimitWaitNotice,
} from "./rate_limit_waits.ts";
import type { JobLogRow, JobRow, ReviewRow } from "../../store/rows.ts";

/** True for the skips a policy left waiting on a maintainer's request. */
export function isWaitingForRequest(reason: string | null): boolean {
  return Boolean(reason?.endsWith("waiting for a maintainer request."));
}

export function jobLabel(job: JobRow): string {
  if (job.type === "init") return "Set up repository";
  if (job.type === "remake") return "Synced knowledge";
  if (job.type === "review") {
    return job.pr_number ? `Review #${job.pr_number}` : "Review";
  }
  return jobKindText(job);
}

/** The job page title, "Init · widgets": the kind of job, then the
 * repository's short name. */
function jobTitle(job: JobRow): string {
  const kind =
    job.type === "init"
      ? "Init"
      : job.type === "remake"
        ? "Sync"
        : job.type === "review"
          ? job.pr_number
            ? `Review #${job.pr_number}`
            : "Review"
          : jobKindText(job);
  return `${kind} · ${job.repo.split("/").pop() ?? job.repo}`;
}

/** The badge of a job's state. A failed job links to its log. */
export function jobStatus(job: JobRow): string {
  if (job.status === "done") return dsBadge("ok", "Done");
  if (job.status === "failed") return dsBadge("danger", "Failed");
  if (job.status === "canceled") {
    return `<span class="badge warn"${
      job.cancel_reason
        ? ` title="${text(cancelReasonText(job.cancel_reason))}"`
        : ""
    }>Canceled</span>`;
  }
  if (job.status === "queued") return dsBadge("", "Queued");
  return dsBadge("", job.status === "running" ? "Running" : job.status, {
    icon: job.status === "running" ? "loader" : undefined,
    spin: true,
  });
}

function logBlock(logs: JobLogRow[], emptyText: string): string {
  return `<div class="log boxed">${
    logs
      .map(
        (line) =>
          `<p${logClass(line.level)}><time>${clock(line.at)}</time><span>${text(line.message)}</span></p>`,
      )
      .join("") || `<p class="dim"><span>${text(emptyText)}</span></p>`
  }</div>`;
}

export function parseJobArgs(job: JobRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(job.args || "{}");
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function asNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

type Stage = {
  name: string;
  state: string;
  detail?: string;
  percent?: number;
};

function stagesOf(args: Record<string, unknown>): Stage[] {
  return asArray(args.stages).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    const name = asString(row.name);
    if (!name) return [];
    return [
      {
        name,
        state: asString(row.state) ?? "pending",
        detail: asString(row.detail),
        percent: asNumber(row.percent),
      },
    ];
  });
}

function estimateSeconds(args: Record<string, unknown>): number[] {
  const direct = asArray(args.estimateSeconds)
    .map(asNumber)
    .filter((n): n is number => n !== undefined);
  if (direct.length) return direct;
  const estimate = args.estimate;
  if (!estimate || typeof estimate !== "object") return [];
  return asArray((estimate as Record<string, unknown>).seconds)
    .map(asNumber)
    .filter((n): n is number => n !== undefined);
}

function estimateUsd(args: Record<string, unknown>): number[] {
  const estimate = args.estimate;
  if (!estimate || typeof estimate !== "object") return [];
  return asArray((estimate as Record<string, unknown>).usd)
    .map(asNumber)
    .filter((n): n is number => n !== undefined);
}

function runningEstimateUsd(args: Record<string, unknown>): number | undefined {
  return asNumber(args.estimate);
}

function jobDurationMs(
  job: JobRow,
  args: Record<string, unknown>,
  review: ReviewRow | undefined,
): number | undefined {
  const fromArgs = asNumber(args.durationMs);
  if (fromArgs !== undefined) return fromArgs;
  if (
    review &&
    review.duration_ms !== null &&
    review.duration_ms !== undefined
  ) {
    return review.duration_ms;
  }
  if (job.started_at && job.finished_at) {
    const start = Date.parse(job.started_at);
    const end = Date.parse(job.finished_at);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      return end - start;
    }
  }
  return undefined;
}

function jobCost(
  args: Record<string, unknown>,
  review: ReviewRow | undefined,
  jobId?: string,
): number | undefined {
  const fromArgs = asNumber(args.cost);
  if (fromArgs !== undefined) return fromArgs;
  // A knowledge build, a reply or a watch comment keeps its spend in
  // ai_costs, one row per AI call. A total with an unpriced call in it is not
  // a total, so it shows as unknown.
  if (jobId) {
    const spent = aiCostForJob(jobId);
    if (spent && spent.unknownCount === 0) return spent.cost;
  }
  if (
    review &&
    (review.cost_status === "known" ||
      (review.cost_status === null && review.cost !== null))
  ) {
    return review.cost ?? undefined;
  }
  return undefined;
}

function jobDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "n/a";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest}s`;
}

function minutesRange(values: number[]): string {
  if (!values.length) return "";
  const minutes = values.map((value) => Math.round(value / 60));
  const low = Math.min(...minutes);
  const high = Math.max(...minutes);
  return low === high ? `${low} min` : `${low} to ${high} min`;
}

function moneyRange(values: number[]): string {
  if (!values.length) return "";
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? money(low) : `${money(low)} to ${money(high)}`;
}

function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toTimeString().slice(0, 8);
}

function logLevel(level: string): string {
  return ["info", "dim", "ok", "warn", "error"].includes(level)
    ? level
    : "info";
}

/** The class attribute of a log line: a plain line has none. */
function logClass(level: string): string {
  const name = logLevel(level);
  return name === "info" ? "" : ` class="${name}"`;
}

function logLines(logs: JobLogRow[]): string {
  return logs
    .map(
      (line) =>
        `<p${logClass(line.level)} data-seq="${line.seq}"><time>${clock(line.at)}</time><span>${text(line.message)}</span></p>`,
    )
    .join("");
}

function logPanel(
  job: JobRow,
  logs: JobLogRow[],
  live: boolean,
  status: string,
  tone: DsTone,
): string {
  const count = `${logs.length} line${logs.length === 1 ? "" : "s"}`;
  const lastSeq = logs.length ? logs[logs.length - 1]!.seq : 0;
  const emptyLog =
    logs.length === 0
      ? `<p class="log-empty dim"><span>No log lines yet. New lines appear here as the job runs.</span></p>`
      : "";
  return `<section class="card" data-log="${text(job.id)}" data-job="${text(job.id)}" data-live="${live ? "1" : "0"}" data-status="${text(status)}" data-seq="${lastSeq}">
    <div class="log-head"><h2>Log</h2><span class="hint" data-log-count role="status" aria-live="polite">${count}</span><span class="badge${tone ? ` ${tone}` : ""}" data-log-state>${text(status)}</span><button class="btn sm" type="button" data-log-pause>Pause</button>${
      // Clear empties the view of a log that keeps growing. A finished log
      // has nothing more to wait for, so it has no Clear.
      live
        ? `<button class="btn sm" type="button" data-log-clear>Clear</button>`
        : ""
    }<button class="btn sm" type="button" data-log-jump hidden>Jump to latest <span></span></button></div>
    <p class="hint warn" data-log-error hidden></p>
    <div class="log" tabindex="0" role="log" aria-label="Log lines" aria-live="off">${logLines(logs)}${emptyLog}</div>
  </section>`;
}

function stagesBlock(stages: Stage[]): string {
  if (!stages.length) return "";
  const rows = stages
    .map((stage) => {
      const state = ["done", "current", "pending", "skipped"].includes(
        stage.state,
      )
        ? stage.state
        : "pending";
      const cls =
        state === "done" ? "done" : state === "current" ? "now" : "wait";
      const mark =
        state === "done"
          ? icon("check")
          : state === "current"
            ? icon("loader", "spin")
            : icon("circle");
      const percent =
        stage.percent === undefined
          ? ""
          : `<span class="bar"><i style="width: ${Math.max(
              0,
              Math.min(100, stage.percent),
            )}%"></i></span>`;
      const detail = stage.detail ? `<span>${text(stage.detail)}</span>` : "";
      return `<li class="${cls}" data-stage-state="${state}">${mark}<span class="txt"><b>${text(stage.name)}</b>${detail}${percent}</span></li>`;
    })
    .join("");
  return `<ol class="stages">${rows}</ol>`;
}

function runningBody(
  job: JobRow,
  args: Record<string, unknown>,
  logs: JobLogRow[],
): string {
  const spent = asNumber(args.spent);
  const estimate = runningEstimateUsd(args);
  const seconds = estimateSeconds(args);
  const sees = seesCost(job.repo);
  const spentText =
    !sees || spent === undefined
      ? ""
      : `${money(spent)}${estimate === undefined ? "" : ` of ~${money(estimate)}`}`;
  const details = [
    spentText ? { k: "Spent so far", v: text(spentText) } : undefined,
    seconds.length
      ? { k: "Estimated time", v: `${minutesRange(seconds)} left` }
      : undefined,
  ].filter((row): row is { k: string; v: string } => Boolean(row));
  const stages = stagesBlock(stagesOf(args));
  const progress = [
    stages ? dsCard({ title: "Progress", body: stages }) : "",
    details.length
      ? dsCard({
          title: sees ? "Cost and time" : "Time",
          body: dsDl(details),
        })
      : "",
  ].join("");
  return `<p class="hint warn" data-job-refresh-error hidden></p>
    <div class="grid-2" data-job-progress>${progress}</div>
    ${logPanel(job, logs, true, job.status === "queued" ? "Queued" : "Running", "")}`;
}

function producedOf(
  args: Record<string, unknown>,
  job: JobRow,
  review: ReviewRow | undefined,
): { label: string; detail: string } {
  const raw = args.produced;
  if (raw && typeof raw === "object") {
    const row = raw as Record<string, unknown>;
    const label = asString(row.label);
    const detail = asString(row.detail);
    if (label || detail) {
      return { label: label ?? "Done", detail: detail ?? "" };
    }
  }
  if (review) {
    const count = review.findings_count;
    return {
      label: `${count} finding${count === 1 ? "" : "s"}`,
      detail: `from the review of ${job.repo}#${job.pr_number ?? ""}`,
    };
  }
  if (job.type === "init" || job.type === "remake") {
    return {
      label: "No guide yet",
      detail:
        "There is not enough review history to learn from yet. Once this repository has a few reviewed pull requests, run the sync again.",
    };
  }
  return {
    label: "Knowledge updated",
    detail: `from ${job.repo}`,
  };
}

function defaultNextAction(job: JobRow, appConfigured: boolean): string {
  if (job.type === "review") {
    return "Open the pull request to read the review.";
  }
  if (job.type === "init" || job.type === "remake") {
    return appConfigured
      ? "Open a pull request on the repository. It will be reviewed automatically."
      : "Open a pull request on the repository. Connect the GitHub App first so pull requests get reviewed.";
  }
  return "Open the repository to see what changed.";
}

function doneBody(
  job: JobRow,
  args: Record<string, unknown>,
  logs: JobLogRow[],
  review: ReviewRow | undefined,
): string {
  const config = readConfig();
  const appConfigured = Boolean(
    config.githubAppId && resolveAppPrivateKey(config),
  );
  const produced = producedOf(args, job, review);
  const durationMs = jobDurationMs(job, args, review);
  const sees = seesCost(job.repo);
  const cost = sees ? jobCost(args, review, job.id) : undefined;
  const seconds = estimateSeconds(args);
  const usd = estimateUsd(args);
  const tookDetail = seconds.length
    ? `The estimate was ${minutesRange(seconds)}`
    : "";
  const costDetail = usd.length ? `The estimate was ${moneyRange(usd)}` : "";
  const providedNext = asString(args.nextAction);
  const promisedAutomatic =
    providedNext !== undefined &&
    /reviewed automatically|review automatically|will be reviewed/i.test(
      providedNext,
    );
  const next =
    !appConfigured && promisedAutomatic
      ? defaultNextAction(job, false)
      : (providedNext ?? defaultNextAction(job, appConfigured));
  const appLink =
    !appConfigured &&
    (job.type === "init" || job.type === "remake") &&
    allowsPage("/settings/github")
      ? `<a class="btn" href="/settings/github">Connect the GitHub App</a>`
      : "";
  // A review found findings, and the count opens them on the PR page. A
  // setup job learned knowledge.
  const stats = dsStats([
    dsStat({
      label: review ? "Found" : "Learned",
      value: produced.label,
      sub: text(produced.detail),
      icon: review ? "flag" : "book-open",
      href: review ? reviewResultHref(review) : undefined,
    }),
    dsStat({
      label: "Took",
      value: jobDuration(durationMs),
      sub: text(tookDetail),
      icon: "timer",
    }),
    ...(sees
      ? [
          dsStat({
            label: "Cost",
            value: cost === undefined ? "unknown" : money(cost),
            sub: text(costDetail),
            icon: "wallet",
          }),
        ]
      : []),
  ]).replace('class="stats"', sees ? 'class="grid-3"' : 'class="grid-2"');
  const nextCard = dsCard({
    title: "Next",
    body: `<p>${text(next)}</p><div class="actions"><a class="btn pri" href="/repos/${text(
      job.repo,
    )}/knowledge">See the guides</a><a class="btn" href="/repos/${text(job.repo)}/pulls">Review an open PR</a>${appLink}</div>`,
  });
  return `${stats}${nextCard}${logPanel(job, logs, false, "Done", "ok")}`;
}

function noteStatus(review: ReviewRow | undefined): string {
  if (!review) return "";
  return review.note_comment_id
    ? "a note was left on the pull request"
    : "could not post a note on the pull request";
}

export function failureExplanation(error: string | null | undefined): string {
  const value = (error ?? "").toLowerCase();
  if (/empty (answer|review)|returned an empty/.test(value)) {
    return "The model returned an empty answer, so no review was written.";
  }
  if (/\b403\b|resource not accessible|access denied|forbidden/.test(value)) {
    return "GitHub denied the request with a 403. The GitHub App may be missing a permission.";
  }
  if (/\b429\b|too many requests|rate limit/.test(value)) {
    return "GitHub rate limit reached with a 429. Wait a moment and retry.";
  }
  if (/timed out|timeout/.test(value)) {
    return "The request timed out. The provider did not answer in time.";
  }
  return "";
}

/** The model a failed job ran with. A manual or webhook review does not put
 * the model in its job args. The review row records the one it resolved.
 * "unknown" is what a review stores when no model was set. */
export function failedModel(
  args: Record<string, unknown>,
  review: ReviewRow | undefined,
): string | undefined {
  return modelOf(args, review);
}

function failedBody(
  job: JobRow,
  args: Record<string, unknown>,
  logs: JobLogRow[],
  review: ReviewRow | undefined,
): string {
  const provider = asString(args.provider);
  const model = failedModel(args, review);
  const note = noteStatus(review);
  const durationMs = jobDurationMs(job, args, review);
  const cost = seesCost(job.repo) ? jobCost(args, review, job.id) : undefined;
  const explanation = failureExplanation(job.error);
  const rows = [
    provider ? { k: "Provider", v: text(provider) } : undefined,
    model ? { k: "Model", v: `<code>${text(model)}</code>` } : undefined,
    note ? { k: "Pull request note", v: text(note) } : undefined,
    durationMs !== undefined
      ? { k: "Duration", v: text(jobDuration(durationMs)) }
      : undefined,
    cost !== undefined ? { k: "Cost", v: text(money(cost)) } : undefined,
  ].filter((row): row is { k: string; v: string } => Boolean(row));
  return `${
    rows.length ? dsCard({ title: "What happened", body: dsDl(rows) }) : ""
  }${
    explanation
      ? dsNotice("danger", { title: "Why it failed", body: text(explanation) })
      : ""
  }${logPanel(job, logs, false, "Failed", "danger")}`;
}

function otherBody(job: JobRow, logs: JobLogRow[]): string {
  const status =
    job.status === "canceled"
      ? "Canceled"
      : job.status === "queued"
        ? "Queued"
        : job.status;
  return logPanel(
    job,
    logs,
    false,
    status,
    job.status === "canceled" ? "warn" : "",
  );
}

export function liveCard(job: JobRow): string {
  const logs = logsFor(job.repo, getLogsSince(job.id).slice(-24));
  const queued = job.status === "queued";
  return `<section class="card" data-async>
    ${skSlot()}
    <div class="card-head"><div><h2>${jobStatus(job)}<a href="/activity/${text(job.id)}">${text(jobLabel(job))} ${text(job.repo)}</a></h2><p>${queued ? "Queued" : "Started"} ${when(
      job.started_at ?? job.created_at,
    )}</p></div><div class="actions">${
      allows("review.run", job.repo)
        ? `<button class="btn sm" type="button" data-cancel="${text(job.id)}">${queued ? "Cancel" : "Stop"}</button>`
        : ""
    }</div></div>
    <div class="card-body">${logBlock(logs, "Waiting for log lines.")}</div>
  </section>`;
}

/** Where a review's result opens: the round on the PR page, or the tab that
 * lists a push or a CLI review. */
export function reviewResultHref(review: ReviewRow): string {
  if (review.kind === "push") return `/repos/${review.repo}/pushes`;
  if (review.kind === "remote" || !review.pr_number) {
    return `/repos/${review.repo}/remote`;
  }
  return `/repos/${review.repo}/pulls/${review.pr_number}#round-${review.round}`;
}

/** The GitHub review a job posted: the id on the review row, otherwise the
 * one its log names. */
function postedReviewId(
  review: ReviewRow | undefined,
  logs: JobLogRow[],
): string | undefined {
  if (review?.posted_review_id) return review.posted_review_id;
  for (const line of logs) {
    const match =
      /^(?:posted review|reconciled existing GitHub review) (\d+)/.exec(
        line.message,
      );
    if (match) return match[1];
  }
  return undefined;
}

/** Links from a pull request job to the dashboard's pull request page and
 * to the review it posted on GitHub. */
function jobLinks(
  job: JobRow,
  review: ReviewRow | undefined,
  logs: JobLogRow[],
): string {
  if (!job.pr_number) return "";
  const page = `<a class="btn" href="/repos/${text(job.repo)}/pulls/${job.pr_number}${
    review ? `#round-${review.round}` : ""
  }">Pull request</a>`;
  const posted = postedReviewId(review, logs);
  const github = posted
    ? `<a class="btn" href="https://github.com/${text(job.repo)}/pull/${job.pr_number}#pullrequestreview-${text(
        posted,
      )}" target="_blank" rel="noopener">${icon("external-link")}Review on GitHub</a>`
    : "";
  return `${page}${github}`;
}

/** One banner per problem a finished job logged, with the fix. */
function warningBanners(warnings: JobWarning[]): string {
  return warnings
    .map((warning) =>
      dsNotice("warn", {
        title: "Finished with a problem.",
        body: `${text(warning.problem)} ${text(warning.fix)}`,
        icon: "triangle-alert",
        actions:
          warning.fixHref && allowsPage(warning.fixHref)
            ? `<a class="btn" href="${escapeHtml(warning.fixHref)}">Open the GitHub settings</a>`
            : "",
      }).replace(
        '<div class="notice warn"',
        '<div class="notice warn job-warning"',
      ),
    )
    .join("");
}

export function renderJob(
  username: string,
  job: JobRow,
  allLogs: JobLogRow[],
): Response {
  const logs = logsFor(job.repo, allLogs);
  const args = parseJobArgs(job);
  const review = getReviewByJobId(job.id);
  const waits = listRateLimitWaits(job.id);
  const waitSummary = summarizeRateLimitWaits(waits);
  const waitNotice = rateLimitWaitNotice(
    waits,
    waitSummary,
    "Rate-limit waits",
  );
  const waitDetails = rateLimitWaitDetails(waits);
  const live = job.status === "queued" || job.status === "running";
  const failed = job.status === "failed";
  const error = job.error
    ? dsNotice("danger", { title: "The job failed", body: text(job.error) })
    : "";
  const canceled =
    job.status === "canceled" && job.cancel_reason
      ? dsNotice("info", {
          title: cancelReasonText(job.cancel_reason),
          icon: "info",
        })
      : "";
  // A queued job has not started a step yet: it waits, and can be cancelled
  // outright rather than stopped after a step.
  const queued = job.status === "queued";
  // Stop, Retry and the model's setting only for a role that may use them.
  const run = allows("review.run", job.repo);
  const stop =
    live && run
      ? `<button class="btn" type="button" data-cancel="${text(job.id)}">${icon(
          "square",
        )}${queued ? "Cancel" : "Stop after this step"}</button>`
      : "";
  const left = live ? minutesRange(estimateSeconds(args)) : "";
  const stateBadge = jobStatus(job);
  const lead = queued
    ? `${stateBadge} Queued ${when(job.created_at)} · waiting for a worker`
    : live
      ? `${stateBadge} Started ${when(job.started_at ?? job.created_at)}${left ? ` · about ${left} left` : ""}`
      : `<a href="/repos/${text(job.repo)}">${text(job.repo)}</a> · ${stateBadge} ${when(
          job.finished_at ?? job.started_at ?? job.created_at,
        )}`;
  const retryModel = failedModel(args, review);
  let retry = "";
  if (
    failed &&
    (job.type === "init" || job.type === "remake") &&
    allows("repo.sync", job.repo)
  ) {
    retry = `<button class="btn pri" type="button" data-post="/api/repos/${text(
      job.repo,
    )}/remake">Retry</button>`;
  } else if (failed && job.type === "review" && job.pr_number && run) {
    // The model travels with the retry, so a config change since the
    // failure does not swap it for another one.
    // A review a person asked to read the whole pull request keeps reading
    // the whole pull request when it is retried.
    const reviewUrl = `/api/repos/${text(job.repo)}/pulls/${job.pr_number}/review`;
    const scope = args.full === true ? { scope: "whole-pr" } : {};
    const sameBody = { ...(retryModel ? { model: retryModel } : {}), ...scope };
    retry = `<button class="btn pri" type="button" data-post="${reviewUrl}"${
      Object.keys(sameBody).length
        ? ` data-body="${text(JSON.stringify(sameBody))}"`
        : ""
    }>Retry with the same model</button>`;
    // After "Change default model" the user comes back to this row, so it
    // needs a retry that takes the new setting. Shown only when the setting
    // now differs from the model that failed, or the two buttons would do
    // the same thing.
    const configured = readConfig().highModel;
    if (retryModel && configured && configured !== retryModel) {
      retry += `<button class="btn" type="button" data-post="${reviewUrl}"${
        args.full === true ? ` data-body="${text(JSON.stringify(scope))}"` : ""
      }>Retry with ${text(configured)}</button>`;
    }
  }
  const changeModel =
    failed && allows("model.manage")
      ? `<a class="btn" href="/settings/ai">Change default model</a>`
      : "";
  const links = jobLinks(job, review, logs);
  const warnings =
    job.status === "done" ? warningBanners(jobWarnings(logs)) : "";
  let body: string;
  if (live) {
    body = runningBody(job, args, logs);
  } else if (job.status === "done") {
    body = doneBody(job, args, logs, review);
  } else if (failed) {
    body = failedBody(job, args, logs, review);
  } else {
    body = otherBody(job, logs);
  }
  return html(
    layout({
      title: `${jobLabel(job)} · co-maintainer`,
      username,
      active: "/activity",
      body: dsPage(
        `${dsHead({
          title: jobTitle(job),
          leadHtml: lead,
          crumbs: [
            { label: "Activity", href: "/activity" },
            { label: jobLabel(job) },
          ],
          actions: `${stop}${retry}${changeModel}${links}`,
          actionsFull: failed,
        })}${warnings}${error}${canceled}${waitNotice}${body}${waitDetails}`,
        `id="activity-root"`,
      ),
    }),
  );
}
