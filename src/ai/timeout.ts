/** How long one AI request may wait for the provider. Node's own `fetch`
 * gives up after 300 seconds without response headers, which a thinking
 * model on a large pull request can outlast, so every AI call goes through a
 * dispatcher with the configured limit instead. */
import { Agent, Dispatcher1Wrapper } from "undici";
import { readConfig, type UserConfig } from "../config.ts";

export const DEFAULT_AI_TIMEOUT_MINUTES = 15;

/** The configured limit in milliseconds. Unset, zero, negative or not a
 * number means the default. */
export function aiTimeoutMs(config: UserConfig = readConfig()): number {
  const minutes = config.aiTimeoutMinutes;
  const valid =
    typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0;
  return (valid ? minutes : DEFAULT_AI_TIMEOUT_MINUTES) * 60_000;
}

/** An agent that Node's own `fetch` can drive. Node 24 bundles undici 7, whose
 * `fetch` hands a dispatcher the old handler methods. An undici 8 agent alone
 * refuses them and every call fails. The wrapper translates them and keeps the
 * connection on HTTP/1.1. A newer handler passes through it unchanged. */
export function fetchDispatcher(options: Agent.Options): Dispatcher1Wrapper {
  return new Dispatcher1Wrapper(new Agent(options));
}

let cached: { ms: number; agent: Dispatcher1Wrapper } | undefined;

/** One dispatcher per limit, rebuilt only when the setting changes, so a
 * dashboard edit applies to the next AI call without a restart. The limit
 * covers both the wait for headers and any silence inside the body. */
export function aiDispatcher(ms: number = aiTimeoutMs()): Dispatcher1Wrapper {
  if (cached?.ms === ms) return cached.agent;
  const previous = cached?.agent;
  cached = {
    ms,
    agent: fetchDispatcher({ headersTimeout: ms, bodyTimeout: ms }),
  };
  // Requests already running on the old one finish first.
  void previous?.close().catch(() => {});
  return cached.agent;
}

/** The `fetch` option that applies the limit. Node's `fetch` reads
 * `dispatcher`, which the DOM `RequestInit` type does not name, hence the
 * cast. Spread it into an AI call's init. */
export function aiTimeoutInit(): RequestInit {
  return { dispatcher: aiDispatcher() } as unknown as RequestInit;
}
