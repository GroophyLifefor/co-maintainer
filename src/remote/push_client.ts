/** `co-maintainer review --remote --range=<before>..<after>`: commit watch
 * from CI.
 *
 * The step sends the push's diff and waits for the server's review. What it
 * reports and how it exits:
 * - findings are warnings, and the step stays green: the push is already in,
 *   so there is nothing to block.
 * - a review still running after `--timeout-minutes` (default 10) leaves a
 *   notice and stays green. The server finishes the review on its own.
 * - a push merged into a newer push's review leaves a notice and stays green.
 * - a repository that is not initialized is red, unless the GitHub App gave
 *   the commit a skipped check run: then it is a notice.
 * - a server that cannot be reached or rejects the token is red. */
import { getEnv } from "../util/runtime.ts";
import { runFromResult, serverShowsReferences } from "./client.ts";
import { VERSION } from "../version.ts";
import type { ReviewCliArgs } from "../cli/review_args.ts";
import { EXIT_RUNTIME, exitWith } from "../errors.ts";
import { toolUsageFromJson } from "../ai/tool_gate.ts";
import {
  formatHumanReview,
  humanFindingsFromJson,
  type JsonReviewFinding,
} from "../review/review_result.ts";
import { coverageFromResult, warningsFromJson } from "../review/coverage.ts";
import {
  baseUrl,
  die,
  handshakeFailure,
  readApiError,
  remoteFetch,
  remoteFromEnv,
} from "./http.ts";
import { notInitializedError } from "../review/not_initialized.ts";
import { readConfig } from "../config.ts";
import { stripControlChars } from "../util/sanitize.ts";
import { runCommand } from "../pr/checkout.ts";
import {
  assertGitQuiet,
  currentBranch,
  detectRemoteRepo,
  gitRoot,
} from "../local/git_ops.ts";
import { buildLocalRevision } from "../local/git_revision.ts";
import { withCliLogsToStderr } from "../util/log.ts";
import {
  emitGithubOutput,
  escapeData,
  neutralizeCommands,
} from "../cli/review_github.ts";
import { setCliInteractive } from "../cli/args.ts";
import {
  MIN_SERVER_SCHEMA,
  REMOTE_CLI_UPGRADE_COMMAND,
  REMOTE_SCHEMA_VERSION,
} from "./schema.ts";

export const DEFAULT_PUSH_TIMEOUT_MINUTES = 10;

type Cli = ReviewCliArgs & { mode: "remote" };

const ZERO = /^0+$/;

/** A notice the step shows and that never fails it. */
function notice(cli: Cli, message: string): void {
  if (cli.json) {
    console.log(
      JSON.stringify({ schemaVersion: 1, ok: true, mode: "push", message }),
    );
  } else if (cli.output === "github") {
    console.log(`::notice title=co-maintainer::${escapeData(message)}`);
  } else {
    console.log(message);
  }
}

async function git(root: string, args: string[]) {
  return await runCommand("git", args, root);
}

async function resolveCommit(
  root: string,
  rev: string,
): Promise<string | undefined> {
  const result = await git(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${rev}^{commit}`,
  ]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/** `rev` as a full sha, fetching it from the remote when the checkout does
 * not have it (a shallow CI checkout usually holds only `after`). */
async function ensureCommit(
  root: string,
  remote: string,
  rev: string,
): Promise<string | undefined> {
  const local = await resolveCommit(root, rev);
  if (local) return local;
  await git(root, ["fetch", "--quiet", "--no-tags", remote, rev]);
  return await resolveCommit(root, rev);
}

/** Where the diff starts. `before` itself after a normal push. After a
 * force-push `before` is no longer an ancestor, so the commits since the
 * merge base. When `before` cannot be fetched at all, the last commit, with
 * a warning. */
async function diffBase(
  root: string,
  remote: string,
  before: string,
  after: string,
): Promise<string> {
  const have = await ensureCommit(root, remote, before);
  if (have) {
    let base = await git(root, ["merge-base", have, after]);
    if (base.code !== 0) {
      // A shallow checkout can hold both commits and still not their history.
      await git(root, ["fetch", "--quiet", "--no-tags", "--unshallow", remote]);
      base = await git(root, ["merge-base", have, after]);
    }
    if (base.code === 0 && base.stdout.trim()) return base.stdout.trim();
  }
  console.error(
    `Warning: could not fetch ${before.slice(0, 7)}, so only the last commit of this push is reviewed.`,
  );
  // `after^` is no refspec git can fetch, so a depth-one checkout is deepened
  // by one commit to bring the parent in.
  let parent = await resolveCommit(root, `${after}^`);
  if (!parent) {
    await git(root, ["fetch", "--quiet", "--no-tags", "--deepen=1", remote]);
    parent = await resolveCommit(root, `${after}^`);
  }
  if (!parent) {
    die(
      "push_base_missing",
      "Could not find the commit this push starts from.",
    );
  }
  return parent;
}

type ApiError = {
  code?: string;
  message?: string;
  detail?: { before?: string };
};

async function readError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.clone().json()) as { error?: ApiError };
    return body.error ?? {};
  } catch {
    return { message: await readApiError(response) };
  }
}

type PushRange = NonNullable<Cli["range"]>;

type PushConnection = {
  host: string;
  token: string;
  byokKey: string | undefined;
  byokEnabled: boolean;
};

/** Where the server is and whose key pays, from flags, env and config. */
function readPushConnection(cli: Cli): PushConnection {
  const config = readConfig();
  const fromEnv = remoteFromEnv();
  const host = cli.remoteHost ?? fromEnv.host ?? config.remoteHost;
  const token = cli.remoteToken ?? fromEnv.token ?? config.remoteToken;
  if (!host || !token) {
    die(
      "remote_not_configured",
      "Remote review is not configured.",
      "set CM_REMOTE_HOST and CM_REMOTE_TOKEN, or pass --remote-host=... --remote-token=...",
    );
  }
  // The client's own key, as `review --remote` sends it. Before this a push
  // review read the flag and the key but never sent them, and the server paid.
  const byokKey = getEnv("CM_REMOTE_BYOK") ?? config.remoteByok;
  const byokEnabled = cli.remoteByok ?? config.remoteByokDefault ?? false;
  if (byokEnabled && !byokKey) {
    die(
      "remote_byok_not_configured",
      "No BYOK key is set.",
      "co-maintainer config set remote-byok <key>",
    );
  }
  return { host, token, byokKey, byokEnabled };
}

/** A push that creates the branch has no "before": there is nothing it
 * changed to compare with. True when the step ends here. */
function stopAtNewBranch(cli: Cli, range: PushRange): boolean {
  if (!ZERO.test(range.before)) return false;
  notice(cli, "No changes to review.");
  exitWith(0);
  return true;
}

/** The checkout the push is reviewed from. `before` can still move back, when
 * the server asks for a wider range. */
type PushCheckout = {
  root: string;
  repo: string;
  branch: string;
  remoteName: string;
  before: string;
  after: string;
};

async function readPushCheckout(
  cli: Cli,
  range: PushRange,
): Promise<PushCheckout> {
  const root = await gitRoot(process.cwd());
  await assertGitQuiet(root);
  const repo = await detectRemoteRepo(root, cli.repoOverride);
  const branch = await currentBranch(root, cli.branch);
  const remotes = (await git(root, ["remote"])).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const remoteName =
    ["upstream", "origin"].find((name) => remotes.includes(name)) ??
    remotes[0]!;
  const after = await ensureCommit(root, remoteName, range.after);
  if (!after)
    die(
      "push_after_missing",
      `Could not find ${range.after} in this checkout.`,
    );
  const before = (await resolveCommit(root, range.before)) ?? range.before;
  return { root, repo, branch, remoteName, before, after };
}

type PushHandshake = {
  schemaVersion: number;
  minClientSchema: number;
  serverVersion: string;
  repo: { fullName: string };
  sync: { intervalSeconds: number };
  limits: { maxBodyBytes: number };
  features?: string[];
  byok?: { policy?: string };
};

/** Both sides have to speak a schema that can review a push. */
function checkPushSchema(hs: PushHandshake): void {
  if (REMOTE_SCHEMA_VERSION < hs.minClientSchema) {
    die(
      "upgrade_required",
      "This co-maintainer CLI is too old for the server.",
      REMOTE_CLI_UPGRADE_COMMAND,
      4,
    );
  }
  if (hs.schemaVersion < MIN_SERVER_SCHEMA || !hs.features?.includes("push")) {
    die(
      "server_too_old",
      `This server (version ${hs.serverVersion}) cannot review pushes.`,
      "Upgrade the server to 0.6.10 or later.",
      4,
    );
  }
}

/** Whether the server takes, and wants, the client's own key for a push. */
function checkPushByok(hs: PushHandshake, byokEnabled: boolean): void {
  // Never fall back to the server's key without saying so.
  const pushByok = hs.features?.includes("push-byok") ?? false;
  if (byokEnabled && !pushByok) {
    die(
      "remote_byok_unsupported",
      `This server (version ${hs.serverVersion}) does not take your own key for a push.`,
      "Upgrade the server or run without --remote-byok.",
    );
  }
  if (byokEnabled && hs.byok?.policy === "off") {
    die("remote_byok_rejected", "This server does not accept your own key.");
  }
  if (pushByok && hs.byok?.policy === "require" && !byokEnabled) {
    die(
      "remote_byok_required",
      "This server requires your own key.",
      "co-maintainer review --remote --range=... --remote-byok",
    );
  }
}

async function handshakePush(
  connection: PushConnection,
  repo: string,
): Promise<PushHandshake> {
  const { host, token, byokEnabled } = connection;
  const handshake = await remoteFetch(host, token, "/api/remote/handshake", {
    method: "POST",
    body: JSON.stringify({
      schemaVersion: REMOTE_SCHEMA_VERSION,
      clientVersion: VERSION,
      repo,
      purpose: "push",
    }),
  });
  if (!handshake.ok) throw await handshakeFailure(handshake, host, repo);
  const hs = (await handshake.json()) as PushHandshake;
  checkPushSchema(hs);
  checkPushByok(hs, byokEnabled);
  return hs;
}

type BuiltRevision = Awaited<ReturnType<typeof buildLocalRevision>>;

function pushSubmitBody(
  connection: PushConnection,
  checkout: PushCheckout,
  hs: PushHandshake,
  built: BuiltRevision,
): string {
  const { byokKey, byokEnabled } = connection;
  const { branch, before, after } = checkout;
  const body = JSON.stringify({
    schemaVersion: REMOTE_SCHEMA_VERSION,
    requestId: crypto.randomUUID(),
    repo: hs.repo.fullName,
    branch,
    revision: {
      title: "",
      description: "",
      baseLabel: branch,
      files: built.revision.files,
    },
    push: { before, after, ref: `refs/heads/${branch}` },
    ...(byokEnabled ? { byok: { key: byokKey! } } : {}),
  });
  if (body.length > hs.limits.maxBodyBytes) {
    die(
      "payload_too_large",
      "This push is too large for the remote server limit.",
    );
  }
  return body;
}

/** A refused submit that no wider range can fix: a notice for the refusals
 * that keep the step green, an error for the rest. */
function endRefusedSubmit(
  cli: Cli,
  error: ApiError,
  host: string,
  repo: string,
): void {
  if (error.code === "not_initialized_skipped") {
    notice(
      cli,
      `${error.message ?? "This repository is not initialized."} The commit got a skipped check run.`,
    );
    exitWith(0);
    return;
  }
  if (error.code === "not_default_branch") {
    notice(
      cli,
      error.message ?? "Commit watch reviews the default branch only.",
    );
    exitWith(0);
    return;
  }
  if (error.code === "not_initialized") {
    throw notInitializedError(repo, new URL(baseUrl(host)).host);
  }
  die(
    error.code ?? "remote_submit_failed",
    error.message ?? "The server refused the push.",
  );
}

/** The accepted review, and where its range starts after any widening. */
type SubmittedPush = { jobId: string; attached?: boolean; before: string };

/** Sends the push's diff. Undefined when the step ends without a review. */
async function submitPush(
  cli: Cli,
  connection: PushConnection,
  checkout: PushCheckout,
  hs: PushHandshake,
): Promise<SubmittedPush | undefined> {
  const { host, token } = connection;
  const { root, repo, branch, remoteName, after } = checkout;
  let before = checkout.before;
  let submitted: SubmittedPush | undefined;
  // At most one retry: the server asks for a wider range when this push
  // was merged into a waiting review that only this step can diff.
  for (let attempt = 0; attempt < 2 && !submitted; attempt++) {
    const base = await diffBase(root, remoteName, before, after);
    const built = await buildLocalRevision(
      root,
      base,
      branch,
      runCommand,
      after,
    );
    if (built.revision.files.length === 0 && attempt === 0) {
      notice(cli, "No changes to review.");
      exitWith(0);
      return;
    }
    const body = pushSubmitBody(connection, { ...checkout, before }, hs, built);
    const submit = await remoteFetch(host, token, "/api/remote/reviews", {
      method: "POST",
      body,
    });
    if (submit.status === 202) {
      const accepted = (await submit.json()) as {
        jobId: string;
        attached?: boolean;
      };
      submitted = { ...accepted, before };
      break;
    }
    if (submit.status === 200) {
      notice(cli, "No changes to review.");
      exitWith(0);
      return;
    }
    const error = await readError(submit);
    if (
      error.code === "range_extend" &&
      error.detail?.before &&
      attempt === 0
    ) {
      before = error.detail.before;
      continue;
    }
    endRefusedSubmit(cli, error, host, repo);
    return;
  }
  if (!submitted) die("remote_submit_failed", "The server refused the push.");
  if (submitted.attached && !cli.json) {
    console.error(
      "The GitHub App is already reviewing this push, waiting for that review.",
    );
  }
  return submitted;
}

type PushSync = {
  status: string;
  logs: Array<{ seq: number; message: string }>;
  result: Record<string, unknown> | null;
  abort: { reason: string; message: string } | null;
};

async function syncPushReview(
  connection: PushConnection,
  jobId: string,
  afterLogSeq: number,
): Promise<PushSync> {
  const sync = await remoteFetch(
    connection.host,
    connection.token,
    `/api/remote/reviews/${jobId}/sync`,
    {
      method: "POST",
      body: JSON.stringify({
        schemaVersion: REMOTE_SCHEMA_VERSION,
        afterLogSeq,
        toolResults: [],
      }),
    },
  );
  if (!sync.ok) {
    die(
      "remote_sync_failed",
      await readApiError(sync),
      undefined,
      EXIT_RUNTIME,
    );
  }
  return (await sync.json()) as PushSync;
}

/** Prints the server's new log lines and returns the last sequence seen. */
function printPushLogs(
  cli: Cli,
  logs: PushSync["logs"],
  afterLogSeq: number,
): number {
  let last = afterLogSeq;
  for (const line of logs ?? []) {
    last = Math.max(last, line.seq);
    if (!cli.json) {
      console.error(
        cli.output === "github"
          ? neutralizeCommands(line.message)
          : stripControlChars(line.message),
      );
    }
  }
  return last;
}

function reportPushResult(
  cli: Cli,
  result: Record<string, unknown>,
  push: { repo: string; branch: string; before: string; after: string },
  reviewStarted: number,
): void {
  const { repo, branch, before, after } = push;
  const findings = (result.findings ?? []) as JsonReviewFinding[];
  const title = `${repo} · ${branch} · ${before.slice(0, 7)}..${after.slice(0, 7)}`;
  // A push review never blocks, so every finding is a warning.
  const human = humanFindingsFromJson(findings).map((row) => ({
    ...row,
    blocking: false,
  }));
  if (cli.json) {
    console.log(
      JSON.stringify({
        schemaVersion: 1,
        ok: true,
        mode: "push",
        ...result,
      }),
    );
  } else if (cli.output === "github") {
    emitGithubOutput({
      title,
      findings: human,
      coverage: coverageFromResult(result),
      showReferences: serverShowsReferences(result, repo),
      // The cost and time line ci.md promises for every run.
      run: runFromResult(result, performance.now() - reviewStarted),
      warnings: warningsFromJson(result.warnings),
    });
  } else {
    console.log(
      "\n" +
        formatHumanReview({
          title: `co-maintainer commit watch · ${title}`,
          guideBuiltAt: null,
          codegraphState: null,
          findings: human,
          warnings: warningsFromJson(result.warnings),
          coverage: coverageFromResult(result),
          showReferences: serverShowsReferences(result, repo),
          tools: toolUsageFromJson(
            (result.usage as { tools?: unknown } | undefined)?.tools,
          ),
        }) +
        "\n",
    );
  }
}

/** A review the server ended without a result for this step: a notice when
 * it moved into a newer push, an error when it failed. False while it runs. */
function endUnfinishedPush(cli: Cli, payload: PushSync): boolean {
  if (payload.status === "canceled" && payload.abort?.reason === "merged") {
    notice(
      cli,
      `${stripControlChars(payload.abort.message)} The result is on the dashboard.`,
    );
    exitWith(0);
    return true;
  }
  if (payload.status === "failed" || payload.status === "canceled") {
    die(
      stripControlChars(payload.abort?.reason ?? "remote_failed"),
      stripControlChars(
        payload.abort?.message ?? "The push review did not complete.",
      ),
      undefined,
      EXIT_RUNTIME,
    );
  }
  return false;
}

/** Syncs until the review ends or `--timeout-minutes` passes. */
async function followPushReview(
  cli: Cli,
  connection: PushConnection,
  push: { repo: string; branch: string; after: string },
  submitted: SubmittedPush,
  intervalSeconds: number,
  reviewStarted: number,
): Promise<void> {
  const deadline =
    Date.now() + (cli.timeoutMinutes ?? DEFAULT_PUSH_TIMEOUT_MINUTES) * 60_000;
  const intervalMs = intervalSeconds * 1000;
  let afterLogSeq = 0;
  for (;;) {
    const payload = await syncPushReview(
      connection,
      submitted.jobId,
      afterLogSeq,
    );
    afterLogSeq = printPushLogs(cli, payload.logs, afterLogSeq);
    if (payload.status === "done" && payload.result) {
      reportPushResult(
        cli,
        payload.result,
        { ...push, before: submitted.before },
        reviewStarted,
      );
      exitWith(0);
      return;
    }
    if (endUnfinishedPush(cli, payload)) return;
    if (Date.now() >= deadline) {
      notice(
        cli,
        `The review is still running on ${baseUrl(connection.host)}. The result will be on the dashboard.`,
      );
      exitWith(0);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function runRemotePushReview(cli: Cli): Promise<void> {
  const range = cli.range!;
  const connection = readPushConnection(cli);
  setCliInteractive(!cli.json);
  await withCliLogsToStderr(async () => {
    const reviewStarted = performance.now();
    if (stopAtNewBranch(cli, range)) return;
    const checkout = await readPushCheckout(cli, range);
    const hs = await handshakePush(connection, checkout.repo);
    const submitted = await submitPush(cli, connection, checkout, hs);
    if (!submitted) return;
    await followPushReview(
      cli,
      connection,
      checkout,
      submitted,
      hs.sync.intervalSeconds,
      reviewStarted,
    );
  });
}
