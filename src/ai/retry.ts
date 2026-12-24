/** A model call that failed for a passing reason is sent again: a provider
 * that is busy or overloaded, or a request that failed at the network level.
 * The init and sync batch retries on its own, so it turns this off with
 * `AiRequest.callerRetries`. */
import { AsyncLocalStorage } from "node:async_hooks";
import { CliError } from "../cli/error.ts";
import { interruptSignal } from "../util/interrupt.ts";
import { log } from "../util/log.ts";
import type { AiRequest } from "../types.ts";

const MAX_CALL_ATTEMPTS = 3;
const RETRIED_STATUSES = new Set([429, 500, 502, 503, 504, 529]);
const DEFAULT_WAITS_MS = [2_000, 8_000];
const MAX_RETRY_AFTER_SECONDS = 60;

const jobSignal = new AsyncLocalStorage<AbortSignal | undefined>();

/** Runs a job whose cancel ends the wait before a retry. */
export function withRetrySignal<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return jobSignal.run(signal, run);
}

/** The retry-after header in seconds, else the default wait. */
function waitMs(response: Response | undefined, attempt: number): number {
  const header = response?.headers.get("retry-after")?.trim();
  return header && /^\d+$/.test(header)
    ? Math.min(Number(header), MAX_RETRY_AFTER_SECONDS) * 1000
    : DEFAULT_WAITS_MS[attempt - 1]!;
}

/** False when the signal ends the wait, or had already fired. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

function isNetworkFailure(error: unknown): boolean {
  return (
    error instanceof CliError &&
    (error.code === "network_failed" || error.code === "connection_cut")
  );
}

/** One model call, at most three times. `send` makes the request and `read`
 * takes its body, so an answer cut off on the way counts as a network failure.
 * The last answer or error goes back to the caller unchanged. */
export async function callModel<T>(
  request: AiRequest,
  send: () => Promise<Response>,
  read: (response: Response) => Promise<T>,
): Promise<{ response: Response; body: T }> {
  const signals = [interruptSignal(), jobSignal.getStore()].filter(
    (signal) => signal !== undefined,
  );
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  const attempts = request.callerRetries ? 1 : MAX_CALL_ATTEMPTS;
  const retry = async (
    attempt: number,
    cause: string,
    response?: Response,
  ): Promise<boolean> => {
    if (attempt >= attempts || signal?.aborted) return false;
    const ms = waitMs(response, attempt);
    log(
      "info",
      `model call failed ${cause}, attempt ${attempt + 1} of ${attempts} in ${ms / 1000} s`,
    );
    // The signal can fire after the timer and before the call resumes.
    return (await pause(ms, signal)) && !signal?.aborted;
  };
  for (let attempt = 1; ; attempt++) {
    let answer: { response: Response; body: T };
    try {
      const response = await send();
      answer = { response, body: await read(response) };
    } catch (error) {
      if (
        isNetworkFailure(error) &&
        (await retry(attempt, "at the network level"))
      ) {
        continue;
      }
      throw error;
    }
    const { status } = answer.response;
    if (
      RETRIED_STATUSES.has(status) &&
      (await retry(attempt, `with ${status}`, answer.response))
    ) {
      continue;
    }
    return answer;
  }
}
