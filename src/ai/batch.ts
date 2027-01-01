import { cacheGet, cacheSet } from "../store/cache_db.ts";
import type { AiProvider, AiRequest, AiResponse } from "../types.ts";
import { isNotFound, readTextFile } from "../util/runtime.ts";
import { formatError } from "../errors.ts";
import { recordRateLimitWait } from "../services/rate_limit.ts";
import { log } from "../util/log.ts";
import { interrupted, interruptSignal } from "../util/interrupt.ts";
import { OutputLimitError } from "./output_limit.ts";
import { mapWithLimit } from "../util/map_limit.ts";

type JobRecord = {
  status: "done" | "quarantine";
  response?: AiResponse;
  error?: string;
  updatedAt: string;
};

type JobCache = Record<string, JobRecord>;
type Unit = { index: number; id: string; request: AiRequest };
type UsageSink = (job: string, response: AiResponse) => Promise<void>;

/** Returns `null` when a response is usable, or a short reason when it is not.
 * `synthesis.ts` supplies one that parses the model text, because a syntactically
 * fine HTTP response can still be unparseable output, and caching that is what
 * poisoned every later `sync`. */
export type AiValidator = (
  request: AiRequest,
  response: AiResponse,
) => string | null;

/** A provider call and an unusable response are both retried this many times
 * before the batch gives up and the run fails. */
export const MAX_ATTEMPTS = 3;

/** A rate-limited unit gets more tries than a broken one. The provider needs a
 * window to recover, and giving up after three fast retries fails a run that
 * would have gone through a minute later. Only `429`/`rate limit` failures use
 * this bound. */
export const MAX_RATE_LIMIT_ATTEMPTS = 6;
const RATE_LIMIT_BACKOFF_MS = [5_000, 15_000, 30_000, 45_000, 60_000];

/** True when a failure is the provider throttling, not a broken request. */
export function isRateLimit(reason: string): boolean {
  return /429|rate limit/i.test(reason);
}

/** How long to wait before the next attempt. Zero unless the failure is a rate
 * limit, so every other failure retries immediately. Exported so the schedule
 * can be tested without waiting on it. */
export function retryDelayMs(reason: string, attempt: number): number {
  if (!isRateLimit(reason)) return 0;
  return RATE_LIMIT_BACKOFF_MS[
    Math.min(attempt - 1, RATE_LIMIT_BACKOFF_MS.length - 1)
  ]!;
}

/** Waits `ms`, or less when Ctrl-C comes first. A rate-limit wait is up to a
 * minute, and an interrupted run should not sit through it. */
function pause(ms: number): Promise<void> {
  const signal = interruptSignal();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export class AiBatch {
  private records: JobCache = {};
  private loaded = false;
  private saveChain = Promise.resolve();
  private readonly provider: AiProvider;
  private readonly repo: string;
  private readonly concurrency: number;
  private readonly profile: string;
  private readonly validate?: AiValidator;

  constructor(
    provider: AiProvider,
    repo: string,
    concurrency: number,
    profile: string,
    validate?: AiValidator,
  ) {
    this.provider = provider;
    this.repo = repo;
    this.concurrency = concurrency;
    this.profile = profile;
    this.validate = validate;
  }

  async run(
    requests: AiRequest[],
    usage?: UsageSink,
  ): Promise<(AiResponse | undefined)[]> {
    await this.load();
    const results: (AiResponse | undefined)[] = new Array(requests.length);
    const pending: Unit[] = [];

    for (let index = 0; index < requests.length; index++) {
      const request = requests[index];
      const id = await digest(
        JSON.stringify({
          profile: this.profile,
          job: request.job,
          system: request.system,
          prompt: request.prompt,
          maxTokens: request.maxTokens,
        }),
      );
      const cached = this.records[id];
      if (cached?.status === "done" && cached.response) {
        // A `done` record from 0.4.x can hold output that never parsed. Treat
        // that as a miss and delete it so the retry below replaces it. The
        // corrupted record heals on its own the next time its unit runs.
        const reason = this.validate?.(request, cached.response) ?? null;
        if (reason === null) {
          results[index] = cached.response;
          log("ai", `cache hit ${request.job} ${id.slice(0, 8)}`);
        } else {
          delete this.records[id];
          await this.persist();
          log(
            "ai",
            `dropped unusable cache record ${request.job} ${id.slice(0, 8)}: ${reason}`,
          );
          pending.push({ index, id, request });
        }
      } else if (cached?.status === "quarantine") {
        // A provider error from an earlier run is not a permanent verdict: drop
        // the record and try again rather than skipping it forever.
        delete this.records[id];
        await this.persist();
        pending.push({ index, id, request });
      } else {
        pending.push({ index, id, request });
      }
    }

    log(
      "ai",
      `queue ${requests.length} jobs · ${pending.length} pending · concurrency ${this.concurrency}`,
    );
    await mapWithLimit(pending, this.concurrency, async (item) => {
      const startedAt = Date.now();
      log("ai", `start ${item.request.job} ${item.id.slice(0, 8)}`);
      const heartbeat = setInterval(() => {
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        log(
          "ai",
          `still running ${item.request.job} ${item.id.slice(0, 8)} · ${seconds}s`,
        );
      }, 15_000);
      try {
        await this.completeUnit(item, results, usage, startedAt);
      } finally {
        clearInterval(heartbeat);
      }
    });
    await this.saveChain;
    return results;
  }

  /** Runs one unit, retrying a provider error and a response the validator
   * rejects. It never throws for either: a provider error that outlives its
   * retries drops the unit, and so does a response that still does not
   * validate. The caller sees an `undefined` result and decides what a missing
   * unit means: a build stops on a missing extraction unit. The one exception
   * is Ctrl-C: every call then fails at once, and a run that went on without
   * them would write guides with every section dropped. */
  private async completeUnit(
    item: Unit,
    results: (AiResponse | undefined)[],
    usage: UsageSink | undefined,
    startedAt: number,
  ): Promise<void> {
    // The request this attempt sends. It differs from `item.request` only when
    // a cut answer doubled its output limit. The cache id stays the original's.
    let request = item.request;
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.attemptRequest(item, request, attempt);
      if (outcome === undefined) return;
      if ("retry" in outcome) {
        request = outcome.retry;
        continue;
      }
      const verdict = this.checkResponse(
        item,
        request,
        outcome.response,
        attempt,
      );
      if (verdict === "drop") return;
      if (verdict !== "keep") {
        request = verdict.retry;
        continue;
      }
      await this.storeResult(item, outcome.response, results, usage);
      log(
        "ai",
        `${attempt === 1 ? "done" : `retried (${attempt})`} ${item.request.job} ${item.id.slice(0, 8)} · ${Math.round(
          (Date.now() - startedAt) / 1000,
        )}s`,
      );
      return;
    }
  }

  /** The request for the next try after an answer stopped at the output limit:
   * twice the limit when the request grows, else the same request. */
  private growRequest(item: Unit, request: AiRequest): AiRequest {
    if (!request.growOnCutOff) return request;
    const doubled = request.maxTokens * 2;
    log(
      "ai",
      `${request.job} ${item.id.slice(0, 8)} stopped at the output limit (${request.maxTokens} tokens), next try gets ${doubled}`,
    );
    return { ...request, maxTokens: doubled };
  }

  /** Makes one provider call. Gives its response, or the request to retry
   * with after an error, or `undefined` when the unit is given up. Throws the
   * provider's error after Ctrl-C. */
  private async attemptRequest(
    item: Unit,
    request: AiRequest,
    attempt: number,
  ): Promise<{ response: AiResponse } | { retry: AiRequest } | undefined> {
    try {
      // The batch retries on its own, so the provider does not.
      const response = await this.provider.complete({
        ...request,
        callerRetries: true,
      });
      return { response };
    } catch (error) {
      if (interrupted()) throw error;
      const reason = formatError(error);
      const limit = isRateLimit(reason)
        ? MAX_RATE_LIMIT_ATTEMPTS
        : MAX_ATTEMPTS;
      log(
        "ai",
        `call failed ${attempt}/${limit} ${item.request.job} ${item.id.slice(0, 8)}: ${reason}`,
      );
      if (attempt >= limit) {
        log(
          "ai",
          `gave up ${item.request.job} ${item.id.slice(0, 8)} after ${attempt} attempts, continuing without it`,
        );
        return undefined;
      }
      const retry =
        error instanceof OutputLimitError
          ? this.growRequest(item, request)
          : request;
      await this.waitBeforeRetry(item, reason, attempt, error);
      return { retry };
    }
  }

  /** Waits out a rate limit and records the wait. Other failures do not wait.
   * Throws `error` when Ctrl-C ends the wait. */
  private async waitBeforeRetry(
    item: Unit,
    reason: string,
    attempt: number,
    error: unknown,
  ): Promise<void> {
    const wait = retryDelayMs(reason, attempt);
    if (wait <= 0) return;
    recordRateLimitWait({
      service: "openrouter",
      stage: item.request.job,
      reason,
      seconds: wait / 1000,
    });
    log(
      "ai",
      `waiting ${Math.round(wait / 1000)}s before retry (provider is rate limiting)`,
    );
    await pause(wait);
    if (interrupted()) throw error;
  }

  /** Decides what happens to a response: keep it, drop the unit, or retry. */
  private checkResponse(
    item: Unit,
    request: AiRequest,
    response: AiResponse,
    attempt: number,
  ): "keep" | "drop" | { retry: AiRequest } {
    const reason = this.validate?.(request, response) ?? null;
    if (reason !== null && attempt < MAX_ATTEMPTS) {
      log(
        "ai",
        `output rejected ${attempt}/${MAX_ATTEMPTS} ${item.request.job} ${item.id.slice(0, 8)}: ${reason}`,
      );
      return {
        retry: response.cutOff ? this.growRequest(item, request) : request,
      };
    }
    // A cut answer can still validate, for example a `[]` before the real
    // array that the limit cut. It is incomplete either way, so a request
    // that grows asks again. The last attempt keeps what it got.
    if (
      reason === null &&
      response.cutOff &&
      request.growOnCutOff &&
      attempt < MAX_ATTEMPTS
    ) {
      log(
        "ai",
        `cut answer ${attempt}/${MAX_ATTEMPTS} ${item.request.job} ${item.id.slice(0, 8)}: it validated but stopped at the output limit`,
      );
      return { retry: this.growRequest(item, request) };
    }
    if (reason !== null) {
      // The last attempt still failed its contract. Do not cache it, so a
      // later sync retries instead of replaying the same unusable output, and
      // do not throw: the run keeps its other work.
      log(
        "ai",
        `dropping ${item.request.job} ${item.id.slice(0, 8)} after ${attempt} attempts: ${reason}`,
      );
      return "drop";
    }
    return "keep";
  }

  /** Caches a kept response, sets the unit's result and reports its usage. */
  private async storeResult(
    item: Unit,
    response: AiResponse,
    results: (AiResponse | undefined)[],
    usage: UsageSink | undefined,
  ): Promise<void> {
    this.records[item.id] = {
      status: "done",
      response,
      updatedAt: new Date().toISOString(),
    };
    results[item.index] = response;
    await this.persist();
    if (usage) await usage(item.request.job, response);
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const key = `${this.repo}:${this.profile}`;
    const cached = await cacheGet("ai-jobs", key);
    if (cached) {
      this.records = JSON.parse(cached) as JobCache;
      this.loaded = true;
      return;
    }
    try {
      this.records = JSON.parse(
        await readTextFile(`.cache/${this.repo}/ai-jobs.json`),
      ) as JobCache;
      await cacheSet("ai-jobs", key, JSON.stringify(this.records));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify(this.records, null, 2) + "\n";
    this.saveChain = this.saveChain.then(async () => {
      await cacheSet("ai-jobs", `${this.repo}:${this.profile}`, snapshot);
    });
    await this.saveChain;
  }
}
