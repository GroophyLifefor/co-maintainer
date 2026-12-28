import { githubApiUrl, PUBLIC_API } from "./api_url.ts";
import {
  isRetryableRead,
  isTransientFailure,
  paginate,
  probeDelay,
  RATE_LIMIT_PROBE_MS,
  rateLimitError,
  secondaryWaitSeconds,
  sleep,
  transientDelay,
  transientRetries,
  waitForRateLimit,
  waitForSecondaryLimit,
} from "./client.ts";
import type { GitHubClient } from "../types.ts";
import { log } from "../util/log.ts";
import { ghArgsCall, noteDebugCall, setDebugCalls } from "./debug_calls.ts";
import { interrupted } from "../util/interrupt.ts";
import { CliError, EXIT_RUNTIME, EXIT_USAGE } from "../errors.ts";
import {
  commandOutput,
  commandWithInput,
  getEnv,
  type CommandOptions,
  type CommandOutput,
} from "../util/runtime.ts";

const PULSE_MS = 120_000;

/** Test seam: `CM_GH_BIN` replaces the `gh` command and `CM_GH_SCRIPT` (if
 * set) is prepended as its first argument, so a fake can be run as
 * `<bin> <script> api …` with no shell. Unset means the real `gh` on PATH, so
 * production behaviour is unchanged. Spawning without a shell matters: a shell
 * concatenates arguments unescaped, so an endpoint's `?`, `&` and `=` would be
 * reinterpreted by cmd.exe on Windows. */
function ghSpawn(): { command: string; prefix: string[] } {
  const bin = getEnv("CM_GH_BIN");
  if (!bin) return { command: "gh", prefix: [] };
  const script = getEnv("CM_GH_SCRIPT");
  return { command: bin, prefix: script ? [script] : [] };
}

/** Answers a `gh` call in this process. `input` is the body sent on stdin. */
export type GhRunner = (
  args: string[],
  input?: string,
) => Promise<CommandOutput>;

let ghRunner: GhRunner | undefined;

/** Test seam: `e2e:simulate` answers `gh` in its own process, because a
 * child process cannot reach the GitHub it simulates in memory. Unset means
 * the `gh` process, so production behaviour is unchanged. */
export function setGhRunner(runner: GhRunner | undefined): void {
  ghRunner = runner;
}

/** `gh` picks its own host from a relative endpoint, so for another address
 * the endpoint is sent as a full URL. `gh` then signs the request with its
 * login for that host, never with the github.com one. */
function atConfiguredAddress(args: string[]): string[] {
  const base = githubApiUrl();
  if (args[0] !== "api" || base === PUBLIC_API) return args;
  // The endpoint follows `api`, or `api -X METHOD` for a write.
  const at = args[1] === "-X" ? 3 : 1;
  return args.map((arg, i) => (i === at ? `${base}/${arg}` : arg));
}

function runGh(args: string[], input?: string): Promise<CommandOutput> {
  const call = ghArgsCall(args);
  if (call) noteDebugCall("gh", call.method, call.endpoint);
  if (ghRunner) return ghRunner(args, input);
  const { command, prefix } = ghSpawn();
  const options: CommandOptions = {
    args: [...prefix, ...atConfiguredAddress(args)],
    stdout: "piped",
    stderr: "piped",
  };
  return input === undefined
    ? commandOutput(command, options)
    : commandWithInput(command, { ...options, stdin: "piped" }, input);
}

type QuotaRow = { limit?: number; remaining?: number; reset?: number };
type QuotaBody = { resources?: { core?: QuotaRow; search?: QuotaRow } };
type Bucket = { remaining: number; resetAt: Date };

/** Splits what `gh api --include` prints: the status line and the headers,
 * a blank line, then the body. Output with no status line is all body. */
function readAnswer(stdout: Uint8Array): { head: string; body: string } {
  const text = new TextDecoder().decode(stdout);
  const gap = text.startsWith("HTTP/") ? /\r?\n\r?\n/.exec(text) : null;
  return gap
    ? {
        head: text.slice(0, gap.index),
        body: text.slice(gap.index + gap[0].length),
      }
    : { head: "", body: text };
}

/** A secondary rate limit leaves requests in the primary bucket, so only the
 * refusal itself shows it: its message, or a `retry-after` on a 403 or 429.
 * `undefined` is any other failure. */
function secondaryLimit(
  head: string,
  stderr: string,
): { retryAfter?: number } | undefined {
  const header = /^retry-after:\s*(\d+)\s*$/im.exec(head)?.[1];
  const retryAfter =
    header !== undefined && /^HTTP\/\S+ (403|429)\b/.test(head)
      ? Number(header)
      : undefined;
  return retryAfter !== undefined ||
    /secondary rate limit|abuse detection/i.test(stderr)
    ? { retryAfter }
    : undefined;
}

function secondaryLimitError(
  method: string,
  endpoint: string,
  stderr: string,
): CliError {
  return new CliError(
    "github_rate_limited",
    `GitHub rate limited this call: ${method} ${endpoint}.`,
    `It is temporary, try again later. gh said: ${stderr}`,
    EXIT_RUNTIME,
  );
}

/** Turns a failed `gh api` call into a message that says what broke, why, and
 * what to do next. The four shapes that came up in practice:
 * `gh` missing from PATH, the repo missing or unreadable, an empty stderr, and
 * everything else. The first line is the only part a human reads, so it always
 * names the situation. The raw gh text moves to the hint so it stays available
 * without drowning the message. */
function ghFailure(method: string, endpoint: string, stderr: string): CliError {
  if (/ENOENT|command not found|not recognized/i.test(stderr)) {
    return new CliError(
      "gh_not_installed",
      "GitHub CLI (gh) was not found.",
      "Install it from https://cli.github.com or use --auth=pat.",
      EXIT_USAGE,
    );
  }
  if (
    /gh auth login|GH_TOKEN|not logged in|HTTP 401|Bad credentials/i.test(
      stderr,
    )
  ) {
    return new CliError(
      "gh_not_signed_in",
      `gh is not signed in to GitHub, so it could not read ${endpoint}.`,
      "Run gh auth login, set GH_TOKEN, or skip gh with --auth=pat --github-pat=TOKEN.",
      EXIT_RUNTIME,
    );
  }
  if (/HTTP 404|Not Found/i.test(stderr)) {
    // The endpoint is `repos/owner/repo/...`. The user thinks in `owner/repo`.
    const match = endpoint.match(/^repos\/([^/]+)\/([^/]+)/);
    const subject = match ? `${match[1]}/${match[2]}` : endpoint;
    return new CliError(
      "repo_not_found",
      `${subject} was not found, or your GitHub account cannot read it.`,
      "Check the name and run gh auth status.",
      EXIT_USAGE,
    );
  }
  if (/HTTP 403/i.test(stderr)) {
    return new CliError(
      "github_forbidden",
      `GitHub refused ${method} ${endpoint}.`,
      `Your gh login needs the repo scope. Run gh auth refresh -s repo. gh said: ${stderr}`,
      EXIT_USAGE,
    );
  }
  // An empty stderr used to collapse to just the endpoint, which told the user
  // nothing about what happened.
  if (stderr.length === 0) {
    return new CliError(
      "gh_failed",
      `gh exited without an error message while reading ${endpoint}.`,
      "Run gh auth status and try again with --debug.",
      EXIT_RUNTIME,
    );
  }
  return new CliError(
    "gh_failed",
    `gh could not read ${endpoint}.`,
    `gh said: ${stderr}`,
    EXIT_RUNTIME,
  );
}

/** A 404 for a pull request, when the repository itself can be read. gh says
 * the same "Not Found" for both, so one more call tells them apart: without
 * it a wrong number was reported as a repository that does not exist. */
async function missingPullRequest(
  endpoint: string,
  stderr: string,
): Promise<CliError | undefined> {
  if (!/HTTP 404|Not Found/i.test(stderr)) return undefined;
  const match = endpoint.match(/^(repos\/([^/]+)\/([^/]+))\/pulls\/(\d+)/);
  if (!match) return undefined;
  try {
    const repo = await runGh(["api", match[1]!]);
    if (!repo.success) return undefined;
  } catch {
    return undefined;
  }
  return new CliError(
    "pull_request_not_found",
    `Pull request #${match[4]} was not found in ${match[2]}/${match[3]}.`,
    "Check the number.",
    EXIT_USAGE,
  );
}

let lastCallAt = 0;
let pulse: ReturnType<typeof setInterval> | undefined;

function count(value: number | undefined): string {
  return typeof value === "number" ? String(value) : "?";
}

function hhmm(reset: number | undefined): string {
  if (typeof reset !== "number" || !Number.isFinite(reset)) return "??:??";
  const date = new Date(reset * 1000);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** `core 4120/5000 · search 28/30 · reset 21:58` from a `rate_limit` body. */
export function quotaLine(body: QuotaBody): string {
  const core = body.resources?.core;
  const search = body.resources?.search;
  return `github quota · core ${count(core?.remaining)}/${count(core?.limit)} · search ${count(search?.remaining)}/${count(search?.limit)} · reset ${hhmm(core?.reset)}`;
}

async function printQuota(): Promise<void> {
  try {
    const result = await runGh(["api", "rate_limit"]);
    if (!result.success) return;
    log(
      "debug",
      quotaLine(JSON.parse(new TextDecoder().decode(result.stdout))),
    );
  } catch {
    // The line is diagnostic. The request it follows still stands.
  }
}

function unref(timer: ReturnType<typeof setInterval>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    timer.unref();
  }
}

/** While `gh` calls keep landing, print the quota every two minutes.
 * The probe itself does not count as a call, so a quiet process stops. */
function noteGhCall(debug: boolean): void {
  if (!debug) return;
  lastCallAt = Date.now();
  if (pulse) return;
  const timer = setInterval(() => {
    if (Date.now() - lastCallAt > PULSE_MS) {
      clearInterval(timer);
      pulse = undefined;
      return;
    }
    void printQuota();
  }, PULSE_MS);
  unref(timer);
  pulse = timer;
}

async function readLimit(endpoint: string): Promise<Bucket | undefined> {
  try {
    const result = await runGh(["api", "rate_limit"]);
    if (!result.success) return undefined;
    const body = JSON.parse(
      new TextDecoder().decode(result.stdout),
    ) as QuotaBody;
    const row = endpoint.startsWith("search/")
      ? body.resources?.search
      : body.resources?.core;
    if (
      !row ||
      typeof row.remaining !== "number" ||
      typeof row.reset !== "number"
    ) {
      return undefined;
    }
    return { remaining: row.remaining, resetAt: new Date(row.reset * 1000) };
  } catch {
    return undefined;
  }
}

export class GhClient implements GitHubClient {
  private readonly debug: boolean;

  constructor(debug = false) {
    // No GitHub work starts on a refused address.
    githubApiUrl();
    this.debug = debug;
    if (debug) setDebugCalls(true);
  }

  request<T>(endpoint: string): Promise<T> {
    return this.call("GET", endpoint, () =>
      runGh(["api", endpoint, "--include"]),
    );
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    return this.send(endpoint, "POST", body);
  }

  createCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    return this.write<T>(endpoint, body);
  }

  updateCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    return this.send(endpoint, "PATCH", body);
  }

  pages<T>(
    endpoint: string,
    limit?: number,
    progress?: (page: number, fetched: number) => void,
  ): Promise<T[]> {
    return paginate((e) => this.request<T[]>(e), endpoint, limit, progress);
  }

  private send<T>(
    endpoint: string,
    method: "POST" | "PATCH",
    body: unknown,
  ): Promise<T> {
    return this.call(method, endpoint, () =>
      runGh(
        ["api", "-X", method, endpoint, "--input", "-", "--include"],
        JSON.stringify(body),
      ),
    );
  }

  private async call<T>(
    method: string,
    endpoint: string,
    run: () => Promise<CommandOutput>,
  ): Promise<T> {
    noteGhCall(this.debug);
    const started = Date.now();
    let spun = false;
    let transient = 0;
    let secondaryAttempt = 1;
    for (;;) {
      // A missing `gh` binary rejects the spawn instead of returning a failed
      // result, so the ENOENT case has to be caught here too.
      let result: CommandOutput;
      try {
        result = await run();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/ENOENT/i.test(message)) {
          throw new CliError(
            "gh_not_installed",
            "GitHub CLI (gh) was not found.",
            "Install it from https://cli.github.com or use --auth=pat.",
            EXIT_USAGE,
          );
        }
        throw error;
      }
      const answer = readAnswer(result.stdout);
      if (result.success) {
        try {
          return JSON.parse(answer.body) as T;
        } catch {
          throw new Error(`gh returned invalid JSON for ${endpoint}`);
        }
      }
      const error = new TextDecoder().decode(result.stderr).trim();
      const bucket = await readLimit(endpoint);
      const limited = bucket
        ? bucket.remaining === 0
        : /rate limit/i.test(error);
      // A primary limit at zero keeps its own wait, further down.
      const secondary =
        bucket?.remaining === 0
          ? undefined
          : secondaryLimit(answer.head, error);
      if (secondary) {
        // Three attempts in all, as on the REST client. GitHub did not do a
        // write it refused for this, so sending it again cannot post twice.
        if (secondaryAttempt >= 3) {
          throw secondaryLimitError(method, endpoint, error);
        }
        await waitForSecondaryLimit(
          secondary.retryAfter ?? secondaryWaitSeconds(secondaryAttempt),
          `secondary rate limit on ${endpoint} (attempt ${secondaryAttempt} of 3)`,
        );
        secondaryAttempt++;
        // A Stop during the wait sends no retry.
        if (interrupted()) {
          throw secondaryLimitError(method, endpoint, error);
        }
        continue;
      }
      const wait =
        !limited &&
        isRetryableRead(method, endpoint) &&
        isTransientFailure(error)
          ? transientDelay(transient)
          : undefined;
      if (wait !== undefined) {
        transient++;
        log(
          "github",
          `temporary GitHub error on ${endpoint}, retry ${transient} of ${transientRetries()} in ${wait / 1000}s: ${error.split("\n")[0]}`,
        );
        await sleep(wait);
        // A Stop during the wait sends no retry.
        if (interrupted()) throw ghFailure(method, endpoint, error);
        continue;
      }
      if (!limited) {
        throw (
          (await missingPullRequest(endpoint, error)) ??
          ghFailure(method, endpoint, error)
        );
      }
      const resetAt =
        bucket?.resetAt ?? new Date(Date.now() + RATE_LIMIT_PROBE_MS);
      const delay = probeDelay(resetAt, Date.now());
      if (delay === 0) {
        if (spun) throw rateLimitError(resetAt);
        spun = true;
        continue;
      }
      spun = false;
      await waitForRateLimit(resetAt, started);
    }
  }
}
