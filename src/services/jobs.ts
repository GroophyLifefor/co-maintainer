import { withRetrySignal } from "../ai/retry.ts";
import { readConfig } from "../config.ts";
import {
  budgetVersion,
  mayStartReview,
  noteReviewCost,
  takeJobRequests,
} from "../github/budget.ts";
import { getRepo } from "../store/repos.ts";
import {
  claimJob,
  getJob,
  getQueuedJobByKey,
  getRunningJobByKey,
  countQueuedJobs,
  insertJob,
  listJobs,
  listQueuedInStartOrder,
  setJobStatus,
} from "../store/jobs.ts";
import { appendLog as storeAppendLog, listLogs } from "../store/job_logs.ts";
import { redact } from "../util/redact.ts";
import { getEnv } from "../util/runtime.ts";
import { abortQueuedRemoteReviewRow } from "./remote_review_abort.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { withRateLimitJob } from "./rate_limit.ts";
import type { JobLogRow, JobRow } from "../store/rows.ts";

export type LogFn = (level: string, message: string) => void;

export type JobHandler = {
  run(job: JobRow, log: LogFn, signal: AbortSignal): Promise<void>;
  /** Called instead of `run` for a job found in `status = 'running'` at
   * boot: reconciles against whatever might already have happened rather
   * than blindly repeating side effects. Omit it when `run` is idempotent. */
  reconcile?(job: JobRow, log: LogFn): Promise<"done" | "canceled" | void>;
};

const handlers = new Map<string, JobHandler>();

// Default caps so an unconfigured server is not a free-for-all. An operator can
// still set 0 in config to opt back into unlimited.
const DEFAULT_MAX_CONCURRENT_JOBS = 4;
const DEFAULT_MAX_REMOTE_REVIEWS_PER_TOKEN = 2;
const DEFAULT_INIT_CONCURRENCY = 2;

/** `CM_INIT_CONCURRENCY`: how many init jobs run at once, so adding many
 * repositories leaves room for reviews. Anything but a positive whole number
 * means the default. */
function initConcurrency(): number {
  const value = Number(getEnv("CM_INIT_CONCURRENCY"));
  return Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_INIT_CONCURRENCY;
}

export function registerHandler(type: string, handler: JobHandler): void {
  handlers.set(type, handler);
}

type Subscriber = (line: JobLogRow) => void;
const subscribers = new Map<string, Set<Subscriber>>();

export function subscribeToLogs(jobId: string, fn: Subscriber): () => void {
  const set = subscribers.get(jobId) ?? new Set();
  set.add(fn);
  subscribers.set(jobId, set);
  return () => set.delete(fn);
}

function log(jobId: string, level: string, message: string): void {
  const clean = redact(message);
  const seq = storeAppendLog(jobId, level, clean);
  const line: JobLogRow = {
    job_id: jobId,
    seq,
    at: new Date().toISOString(),
    level,
    message: clean,
  };
  for (const fn of subscribers.get(jobId) ?? []) fn(line);
}

export function getLogsSince(jobId: string, fromSeq = 0): JobLogRow[] {
  return listLogs(jobId, fromSeq);
}

/** A person asked for one review of the whole pull request and a push
 * replaced that job before it ran: the job that replaces it still reviews
 * the whole pull request, at the newer head, so the request is not lost. */
function keptFullReview(
  existing: JobRow,
  input: { type: string; args?: unknown },
): unknown {
  if (input.type !== "review") return input.args;
  let asked = false;
  try {
    asked = Boolean(
      (JSON.parse(existing.args || "{}") as { full?: unknown }).full,
    );
  } catch {
    return input.args;
  }
  if (!asked) return input.args;
  const args = input.args && typeof input.args === "object" ? input.args : {};
  return { ...args, full: true };
}

export function enqueue(input: {
  type: string;
  repo: string;
  prNumber?: number;
  args?: unknown;
  deliveryId?: string;
  debounceMs?: number;
  queueKey?: string;
}): { id: string; debounced: boolean } {
  const queueKey =
    input.queueKey ??
    (input.type === "review" && input.prNumber !== undefined
      ? `review:${input.repo}:${input.prNumber}`
      : undefined);
  if (queueKey) {
    const existing = getQueuedJobByKey(queueKey);
    if (existing) {
      const age = Date.now() - Date.parse(existing.created_at);
      if (input.debounceMs && age < input.debounceMs) {
        return { id: existing.id, debounced: true };
      }
      const id = crypto.randomUUID();
      setJobStatus(existing.id, "canceled", {
        superseded_by: id,
        cancel_reason: "superseded",
      });
      log(existing.id, "info", `superseded by ${id}`);
      insertJob({
        ...input,
        args: keptFullReview(existing, input),
        id,
        queueKey,
      });
      return { id, debounced: false };
    }
  }
  const id = crypto.randomUUID();
  insertJob({ ...input, id, queueKey });
  return { id, debounced: false };
}

const running = new Map<string, AbortController>();
const pendingCancelReason = new Map<string, string>();

async function runJob(job: JobRow): Promise<void> {
  const handler = handlers.get(job.type);
  const logFn: LogFn = (level, message) => log(job.id, level, message);
  if (!handler) {
    setJobStatus(job.id, "failed", {
      error: `no handler registered for job type ${job.type}`,
    });
    return;
  }
  const controller = new AbortController();
  running.set(job.id, controller);
  try {
    // A cancel also ends the wait before a model call is tried again.
    await withRateLimitJob(job.id, () =>
      withRetrySignal(controller.signal, () =>
        handler.run(job, logFn, controller.signal),
      ),
    );
    const status = controller.signal.aborted ? "canceled" : "done";
    // What a finished review cost in GitHub requests teaches its
    // installation's expected cost. A canceled one stopped early and says
    // nothing about it.
    const spent = takeJobRequests(job.id);
    if (job.type === "review" && status === "done") {
      const installation = getRepo(job.repo)?.installation_id;
      if (installation) noteReviewCost(installation, spent);
    }
    const cancelReason = pendingCancelReason.get(job.id);
    setJobStatus(
      job.id,
      status,
      cancelReason ? { cancel_reason: cancelReason } : {},
    );
    log(job.id, "status", status);
  } catch (error) {
    const status = controller.signal.aborted ? "canceled" : "failed";
    const message = error instanceof Error ? error.message : String(error);
    const cancelReason = pendingCancelReason.get(job.id);
    setJobStatus(
      job.id,
      status,
      controller.signal.aborted
        ? cancelReason
          ? { cancel_reason: cancelReason }
          : {}
        : // The message only: `String(error)` would show the class name, and
          // a remote client prints this text to its user as is.
          { error: message },
    );
    if (status === "failed") log(job.id, "error", message);
    log(job.id, "status", status);
  } finally {
    takeJobRequests(job.id);
    running.delete(job.id);
    pendingCancelReason.delete(job.id);
  }
}

function runningRemoteReviewsPerToken(running: JobRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const job of running) {
    if (job.type !== "remote_review") continue;
    const review = getReviewByJobId(job.id);
    if (!review?.token_id) continue;
    counts.set(review.token_id, (counts.get(review.token_id) ?? 0) + 1);
  }
  return counts;
}

/** How many queued jobs a pass reads at a time. A pass takes the first job it
 * may start, so with a short queue it reads one page, and with a long queue
 * that is blocked it still reads the queue a page at a time and never
 * asks the database about each job. */
const QUEUE_PAGE = 200;

/** Set when a pass found queued reviews it could not start for the budget and
 * nothing it could start: until the time is up the next passes would only
 * repeat it. It holds only while the budget's version, the number of running
 * reviews and the number of queued jobs are the ones the pass saw, so a new
 * hour, a review that finished and a job that arrived each end it at once. */
let budgetBlock: { until: number; signature: string } | undefined;
/** How long a pass blocked by the budget stands, so a long queue that cannot
 * start does not keep the process busy. */
const BUDGET_BLOCK_MS = 1000;

/** Exported for the test that counts what a pass asks the database. */
export function claimNextEligible(
  now: number = Date.now(),
): JobRow | undefined {
  const config = readConfig();
  const perTokenLimit =
    config.maxConcurrentRemoteReviewsPerToken ??
    DEFAULT_MAX_REMOTE_REVIEWS_PER_TOKEN;
  // Running jobs are read once: three counts come from the same list.
  const running = listJobs({ status: "running" });
  const signature = `${budgetVersion()}:${running.filter((j) => j.type === "review").length}:${countQueuedJobs()}`;
  if (
    budgetBlock &&
    now < budgetBlock.until &&
    budgetBlock.signature === signature
  ) {
    return undefined;
  }
  const remoteRunning = perTokenLimit
    ? runningRemoteReviewsPerToken(running)
    : undefined;
  // Push reviews of one repository run one after another, oldest first, so a
  // later push sees the issues an earlier one opened.
  const pushRepos = new Set(
    running.filter((job) => job.type === "push_review").map((job) => job.repo),
  );
  const initLimit = initConcurrency();
  const runningInits = running.filter((job) => job.type === "init").length;
  // What one pass asks about a repository or an installation is asked once.
  const installationOf = new Map<string, number | undefined>();
  const installation = (repo: string): number | undefined => {
    if (!installationOf.has(repo)) {
      installationOf.set(repo, getRepo(repo)?.installation_id ?? undefined);
    }
    return installationOf.get(repo);
  };
  const runningReviews = new Map<number, number>();
  for (const job of running) {
    if (job.type !== "review") continue;
    const id = installation(job.repo);
    if (id) runningReviews.set(id, (runningReviews.get(id) ?? 0) + 1);
  }
  const mayStart = new Map<number, boolean>();
  let skippedForBudget = false;
  for (let offset = 0; ; offset += QUEUE_PAGE) {
    const page = listQueuedInStartOrder(QUEUE_PAGE, offset);
    if (page.length === 0) break;
    for (const candidate of page) {
      if (!handlers.has(candidate.type)) continue;
      if (candidate.type === "init" && runningInits >= initLimit) continue;
      // A review starts only when its installation has the requests left for
      // it. It stays queued otherwise, and the next pass looks again. This is
      // asked before anything that reads the database, and once for every
      // installation.
      if (candidate.type === "review") {
        const id = installation(candidate.repo);
        const key = id ?? -1;
        if (!mayStart.has(key)) {
          mayStart.set(key, mayStartReview(id, runningReviews.get(key) ?? 0));
        }
        if (!mayStart.get(key)) {
          skippedForBudget = true;
          continue;
        }
      }
      if (candidate.queue_key) {
        const busy = getRunningJobByKey(candidate.queue_key);
        if (busy) continue;
      }
      if (candidate.type === "push_review") {
        if (pushRepos.has(candidate.repo)) continue;
        pushRepos.add(candidate.repo);
      }
      if (perTokenLimit && candidate.type === "remote_review") {
        const review = getReviewByJobId(candidate.id);
        const tokenId = review?.token_id;
        if (tokenId && (remoteRunning!.get(tokenId) ?? 0) >= perTokenLimit) {
          continue;
        }
      }
      if (!claimJob(candidate.id)) continue;
      if (perTokenLimit && candidate.type === "remote_review") {
        const review = getReviewByJobId(candidate.id);
        if (review?.token_id) {
          remoteRunning!.set(
            review.token_id,
            (remoteRunning!.get(review.token_id) ?? 0) + 1,
          );
        }
      }
      return getJob(candidate.id);
    }
  }
  budgetBlock = skippedForBudget
    ? { until: now + BUDGET_BLOCK_MS, signature }
    : undefined;
  return undefined;
}

export async function claimAndRun(): Promise<boolean> {
  const limit = readConfig().maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
  if (limit && inFlight.size >= limit) return false;
  const job = claimNextEligible();
  if (!job) return false;
  const run = runJob(job).finally(() => inFlight.delete(run));
  inFlight.add(run);
  await run;
  return true;
}

const inFlight = new Set<Promise<void>>();
let workerTimer: ReturnType<typeof setInterval> | undefined;

function tick(): void {
  const limit = readConfig().maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
  while (!limit || inFlight.size < limit) {
    const job = claimNextEligible();
    if (!job) break;
    const p = runJob(job).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  }
}

export function startWorkerLoop(intervalMs = 1000): void {
  if (workerTimer !== undefined) return;
  workerTimer = setInterval(() => tick(), intervalMs);
  tick();
}

/** How long a shutdown waits for the jobs that are running. */
const SHUTDOWN_WAIT_MS = 30_000;

/** Starts no more jobs and waits for the running ones, but not for ever. A
 * job still running after the wait stays `running` in app.db, so the next
 * start recovers it. */
export async function stopWorkerLoop(): Promise<void> {
  if (workerTimer !== undefined) {
    clearInterval(workerTimer);
    workerTimer = undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = await Promise.race([
    Promise.allSettled([...inFlight]).then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), SHUTDOWN_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (gaveUp) {
    console.log(
      `[serve] ${inFlight.size} job(s) still running after ${SHUTDOWN_WAIT_MS / 1000} seconds, not waiting any longer`,
    );
  }
}

/** Cooperative: aborts a running job's `AbortSignal` if this process is
 * running it, or cancels it outright if it is merely queued. Returns false
 * if neither applies (already finished, or running in another process). */
export function cancel(jobId: string, reason = "dashboard_canceled"): boolean {
  const controller = running.get(jobId);
  if (controller) {
    pendingCancelReason.set(jobId, reason);
    controller.abort();
    return true;
  }
  const job = getJob(jobId);
  if (job?.status === "queued") {
    abortQueuedRemoteReviewRow(jobId);
    setJobStatus(jobId, "canceled", { cancel_reason: reason });
    return true;
  }
  return false;
}

/** Test seam: forget the jobs this process was running, the way a killed
 * process forgets them. Their rows stay as they are, `running` included. */
export function resetJobRunnerForTest(): void {
  inFlight.clear();
  running.clear();
  pendingCancelReason.clear();
}

/** `orphans` are the jobs a previous process left `running`. A caller that
 * runs the worker loop meanwhile reads them before the loop claims a job. */
export async function recoverOrphans(
  orphans: JobRow[] = listJobs({ status: "running" }),
): Promise<number> {
  // Jobs that only need to run again go back to the queue first, so none of
  // them waits behind a slow reconciliation.
  const requeuedFirst = [...orphans].sort(
    (a, b) =>
      Number(Boolean(handlers.get(a.type)?.reconcile)) -
      Number(Boolean(handlers.get(b.type)?.reconcile)),
  );
  for (const job of requeuedFirst) {
    const handler = handlers.get(job.type);
    const logFn: LogFn = (level, message) => log(job.id, level, message);
    const reconcile = handler?.reconcile;
    if (reconcile) {
      logFn(
        "info",
        "recovering after a restart: reconciling instead of rerunning",
      );
      try {
        const outcome = await withRateLimitJob(job.id, () =>
          reconcile(job, logFn),
        );
        setJobStatus(
          job.id,
          outcome === "canceled" ? "canceled" : "done",
          outcome === "canceled" ? { cancel_reason: "server_restarted" } : {},
        );
      } catch (error) {
        setJobStatus(job.id, "failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      logFn("info", "recovering after a restart: requeued from the top");
      setJobStatus(job.id, "queued");
    }
  }
  return orphans.length;
}
