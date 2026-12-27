/** How many GitHub requests an installation has left this hour, and whether a
 * review may start on it (0.7.33).
 *
 * GitHub tells every answer how many requests an installation has left
 * (`x-ratelimit-remaining`) and when the hour resets. A review that starts
 * with too little left stops halfway, holding a slot until the reset, and the
 * other installations' jobs wait behind it. So a queued review starts only
 * when what is left covers it and the reviews already running, with a tenth
 * kept back for the writes that close a review (its check run, a failure
 * note). A review that cannot start stays queued. It is not failed. */

/** The requests one review is expected to make, with room for a large one.
 * The smallest review that approves makes 10 (measured, `--flow=gh-calls`),
 * one that does not approve 9. */
export const REVIEW_COST = 14;
/** What a review that is already running is still expected to spend. Every
 * answer updates the count, so what it has spent is already in it: on average
 * about half of its cost is still to come. */
export const RUNNING_REVIEW_UNFINISHED = Math.ceil(REVIEW_COST / 2);
/** How many finished reviews an installation's cost is learned from, and how
 * many it takes before the learned cost replaces the default (0.7.34). */
const COST_SAMPLES = 20;
const COST_MIN_SAMPLES = 5;
/** A learned cost never goes below what the smallest review makes, or above
 * what a runaway review would otherwise reserve. */
const COST_FLOOR = 9;
const COST_CEILING = 60;
/** The part of the hour's allowance kept back for closing writes. */
export const RESERVE_SHARE = 0.1;

type Budget = { limit: number; remaining: number; resetAtMs: number };

const budgets = new Map<number, Budget>();
let version = 0;
/** Changes whenever what a pass of the scheduler concluded from the budget may
 * no longer hold: a new hour began, or the budgets were forgotten. */
export function budgetVersion(): number {
  return version;
}

/** Reads the limit headers of an answer for this installation's core limit. */
export function noteRateLimit(installationId: number, headers: Headers): void {
  const resource = headers.get("x-ratelimit-resource");
  if (resource !== null && resource !== "core") return;
  const limit = Number(headers.get("x-ratelimit-limit"));
  const remaining = Number(headers.get("x-ratelimit-remaining"));
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (![limit, remaining, reset].every(Number.isFinite)) return;
  if (headers.get("x-ratelimit-remaining") === null) return;
  // Answers to concurrent requests can arrive out of order, and inside one
  // hour what is left only goes down. A higher count with the same or an older
  // reset is an earlier answer arriving late: it must not undo a later one. A
  // later reset is a new hour and replaces what was there.
  const known = budgets.get(installationId);
  if (known) {
    // An answer from an earlier hour than the one on record is stale.
    if (reset * 1000 < known.resetAtMs) return;
    // Inside the same hour the count only goes down.
    if (reset * 1000 === known.resetAtMs && remaining > known.remaining) return;
  }
  // A later reset is a new hour: what was true of the old one is not.
  if (!known || reset * 1000 > known.resetAtMs) version++;
  budgets.set(installationId, {
    limit,
    remaining,
    resetAtMs: reset * 1000,
  });
}

const costSamples = new Map<number, number[]>();
const jobRequests = new Map<string, number>();

/** Counts one GitHub request for the job that is running it. */
export function countJobRequest(jobId: string | undefined): void {
  if (jobId === undefined) return;
  jobRequests.set(jobId, (jobRequests.get(jobId) ?? 0) + 1);
}

/** Returns how many requests the job made, and forgets the count. */
export function takeJobRequests(jobId: string): number {
  const count = jobRequests.get(jobId) ?? 0;
  jobRequests.delete(jobId);
  return count;
}

/** Notes what a finished review of this installation cost in requests. */
export function noteReviewCost(installationId: number, requests: number): void {
  if (!Number.isFinite(requests) || requests <= 0) return;
  const list = costSamples.get(installationId) ?? [];
  list.push(requests);
  if (list.length > COST_SAMPLES) list.shift();
  costSamples.set(installationId, list);
}

/** What a review of this installation is expected to cost: the 90th
 * percentile of its recent reviews once there are enough of them, the default
 * before that. Large pull requests cost more, so the average would let the
 * big ones start short. */
export function reviewCost(installationId: number): number {
  const list = costSamples.get(installationId);
  if (!list || list.length < COST_MIN_SAMPLES) return REVIEW_COST;
  const sorted = [...list].sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(sorted.length * 0.9) - 1]!;
  return Math.min(COST_CEILING, Math.max(COST_FLOOR, p90));
}

/** True when a review may start on this installation. With nothing known, or
 * after the reset, it may. `running` is how many reviews of this installation
 * are already running: they have not spent their share yet. */
export function mayStartReview(
  installationId: number | undefined,
  running: number,
  nowMs: number = Date.now(),
): boolean {
  if (installationId === undefined) return true;
  const budget = budgets.get(installationId);
  if (!budget || nowMs >= budget.resetAtMs) return true;
  const reserve = Math.ceil(budget.limit * RESERVE_SHARE);
  const cost = reviewCost(installationId);
  const expected = running * Math.ceil(cost / 2) + cost;
  return budget.remaining - expected >= reserve;
}

/** Test seam: forget what every installation had left. */
export function resetBudgetsForTest(): void {
  budgets.clear();
  version++;
  costSamples.clear();
  jobRequests.clear();
}
