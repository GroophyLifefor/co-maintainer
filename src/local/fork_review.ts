/** Stage two of a fork review: the Action's serverless mode on `workflow_run`.
 *
 * This run has the model key and a token that can write to the pull request,
 * so nothing of the fork is checked out or run. The changed files come from
 * the artifact of stage one, the rules from the base repository's state branch
 * through the API, and the findings go back as a check run and a comment.
 *
 * The fork controls stage one, so the artifact is only believed where GitHub
 * agrees: the pull request it names must have the head the `workflow_run`
 * event carries, and its files must be the ones GitHub lists for it. */
import { isDeepStrictEqual } from "node:util";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "../cli/args.ts";
import { filterReviewConfigArgs } from "../cli/review_args.ts";
import { finishCarryRun, startCarryRun } from "../review/review_carry.ts";
import {
  appendStepSummary,
  emitGithubFailure,
  githubSummary,
  type GithubSummaryInput,
} from "../cli/review_github.ts";
import {
  humanFindingsFromResolved,
  humanShortTitle,
  sortHumanFindings,
  type HumanFinding,
} from "../review/review_result.ts";
import { reposDir } from "../config.ts";
import { CliError, EXIT_RUNTIME, EXIT_USAGE, exitWith } from "../errors.ts";
import { GitHubHttpError } from "../github/client.ts";
import { PatClient } from "../github/pat.ts";
import { githubPullRequestToRevision } from "../pr/github_revision.ts";
import { reviewWorkspaceRevision } from "../pr/reviewer.ts";
import { assertReadableAnswer } from "../review/failed_answer.ts";
import { loadGuides } from "../review/guides.ts";
import { hasGuides } from "../review/not_initialized.ts";
import {
  addAiMetrics,
  emptyAiMetrics,
  recordAiCost,
} from "../services/setup.ts";
import { aiFor } from "../services/review.ts";
import type { AiProvider, GitHubClient, Json, Options } from "../types.ts";
import { getPull, type GitHubPullRef } from "../github/pull.ts";
import { writeTextFileAtomic } from "../util/atomic.ts";
import { log, withCliLogsToStderr } from "../util/log.ts";
import { breakMentions } from "../util/mentions.ts";
import { maskSecrets } from "../util/redact.ts";
import { summaryFromMetrics } from "../util/run_summary.ts";
import { getEnv, mkdir } from "../util/runtime.ts";
import {
  FILES_FILE,
  forkFiles,
  PULL_FILE,
  type ForkPull,
} from "./fork_artifact.ts";
import { INIT_LINE, STATE_BRANCH, STATE_FILES } from "./serverless.ts";

export const COMMENT_MARKER = "<!-- co-maintainer-fork-review -->";
const CHECK_NAME = "co-maintainer review";
/** The login of the workflow's own token. */
const BOT = "github-actions[bot]";
/** GitHub takes at most 50 annotations in one request. */
const ANNOTATION_BATCH = 50;
/** A comment body and a check summary stop at 65536 characters. */
const BODY_LIMIT = 65_000;
/** GitHub lists no more files of a pull request than this. */
const LISTED_FILES_LIMIT = 3000;
/** The artifact is the fork's to fill, so its size is bounded. */
const ARTIFACT_LIMIT = 50_000_000;

export type ForkClient = GitHubClient &
  Required<Pick<GitHubClient, "write" | "patch">>;

class ForkPatClient extends PatClient implements ForkClient {
  patch<T>(endpoint: string, body: unknown): Promise<T> {
    return this.updateCheckRun<T>(endpoint, body);
  }
}

/** What GitHub says started this run. The fork cannot write any of it. */
export type ForkRun = {
  repo: string;
  private: boolean;
  headSha: string;
  headRepo: string;
};

export function forkRun(event: Json): ForkRun {
  const run = event.workflow_run as Json | undefined;
  const repository = event.repository as Json | undefined;
  if (!run || !repository || run.event !== "pull_request") {
    throw new CliError(
      "usage",
      "The fork review runs on `workflow_run`, after a `pull_request` workflow.",
      undefined,
      EXIT_USAGE,
    );
  }
  return {
    repo: String(repository.full_name),
    private: repository.private === true,
    headSha: String(run.head_sha),
    // A deleted fork has no head repository.
    headRepo: String(
      (run.head_repository as Json | null | undefined)?.full_name ?? "",
    ),
  };
}

function rejected(why: string): CliError {
  return new CliError(
    "fork_artifact",
    `The pull request was not reviewed: ${why}`,
    undefined,
    EXIT_RUNTIME,
  );
}

async function artifactJson(directory: string, name: string): Promise<unknown> {
  const path = join(directory, name);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > ARTIFACT_LIMIT) {
      throw rejected(`${name} of the artifact is not a file of a sane size.`);
    }
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw rejected(`${name} of the artifact could not be read.`);
  }
}

/** Copies the state branch's guide files into the repos directory, read
 * through the API because this run has no checkout. Returns their names. */
export async function loadStateFiles(
  client: GitHubClient,
  repo: string,
): Promise<string[]> {
  const optional = async (endpoint: string): Promise<Json | undefined> => {
    try {
      return await client.request<Json>(endpoint);
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 404) return;
      throw error;
    }
  };
  if (!(await optional(`repos/${repo}/git/ref/heads/${STATE_BRANCH}`))) {
    return [];
  }
  const directory = `${reposDir()}/${repo}`;
  await mkdir(directory, { recursive: true });
  const loaded: string[] = [];
  for (const name of STATE_FILES) {
    const file = await optional(
      `repos/${repo}/contents/${name}?ref=${STATE_BRANCH}`,
    );
    if (!file) continue;
    // A file over 1 MB comes without its content.
    if (file.encoding !== "base64") {
      throw new CliError(
        "state_branch_unreadable",
        `Could not read ${name} of the ${STATE_BRANCH} branch.`,
        undefined,
        EXIT_RUNTIME,
      );
    }
    const text = Buffer.from(String(file.content), "base64").toString("utf8");
    await writeTextFileAtomic(`${directory}/${name}`, text);
    loaded.push(name);
  }
  return loaded;
}

function annotationsOf(findings: HumanFinding[]): Json[] {
  return sortHumanFindings(findings).flatMap((row) => {
    if (row.state === "closed" || !row.path) return [];
    const from = row.lineFrom ?? 0;
    if (from <= 0) return [];
    const short = humanShortTitle(row);
    const title = short
      ? `${row.severity}: ${short}`
      : `${row.severity} finding`;
    return [
      {
        path: row.path,
        start_line: from,
        end_line: Math.max(from, row.lineTo ?? from),
        annotation_level: row.blocking ? "failure" : "warning",
        title: title.slice(0, 255),
        message: (row.body || row.title).slice(0, BODY_LIMIT),
      },
    ];
  });
}

function clip(text: string): string {
  if (text.length <= BODY_LIMIT) return text;
  return `${text.slice(0, BODY_LIMIT)}\n\nCut here, the review is longer than GitHub allows.`;
}

/** The hint of a refused write speaks of the App, so it is replaced with what
 * the workflow has to grant. */
async function granted<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status === 403) {
      throw new Error(
        "GitHub refused to post the review. The fork review workflow needs `checks: write` and `pull-requests: write`.",
      );
    }
    throw error;
  }
}

const MOVED =
  "The pull request has a newer commit, its own run reviews that one.";

async function headOf(
  client: GitHubClient,
  repo: string,
  number: number,
): Promise<GitHubPullRef> {
  return (await getPull(client, repo, number)).head ?? {};
}

/** The check run on the pull request's head, and the one comment of the fork
 * review, edited by each later run. Returns false once the head has moved:
 * the check run belongs to a commit, but the comment is shared by all runs,
 * so the head is read again right before it is written. */
async function post(
  client: ForkClient,
  repo: string,
  number: number,
  headSha: string,
  result: {
    conclusion: "success" | "neutral" | "failure";
    title: string;
    markdown: string;
    annotations: Json[];
  },
): Promise<boolean> {
  // A review takes minutes, and a newer run may have posted meanwhile.
  const moved = async (): Promise<boolean> => {
    const head = await headOf(client, repo, number);
    if (head.sha === headSha) return false;
    skip(MOVED);
    return true;
  };
  if (await moved()) return false;
  // The text quotes a model that read a stranger's diff: it pings nobody.
  const markdown = clip(breakMentions(result.markdown));
  const output = (from: number) => ({
    title: result.title,
    summary: markdown,
    annotations: result.annotations.slice(from, from + ANNOTATION_BATCH),
  });
  const check = await granted(
    client.write<Json>(`repos/${repo}/check-runs`, {
      name: CHECK_NAME,
      head_sha: headSha,
      status: "completed",
      conclusion: result.conclusion,
      output: output(0),
    }),
  );
  for (
    let from = ANNOTATION_BATCH;
    from < result.annotations.length;
    from += ANNOTATION_BATCH
  ) {
    await client.patch(`repos/${repo}/check-runs/${check.id}`, {
      output: output(from),
    });
  }

  const comments = await client.pages<Json>(
    `repos/${repo}/issues/${number}/comments`,
  );
  const own = comments.find(
    (comment) =>
      (comment.user as Json | undefined)?.login === BOT &&
      String(comment.body ?? "").startsWith(COMMENT_MARKER),
  );
  const body = `${COMMENT_MARKER}\n${markdown}`;
  if (await moved()) return false;
  if (own) {
    await granted(
      client.patch(`repos/${repo}/issues/comments/${own.id}`, { body }),
    );
  } else {
    await granted(
      client.write(`repos/${repo}/issues/${number}/comments`, { body }),
    );
  }
  return true;
}

function skip(why: string): void {
  console.log(`::notice title=co-maintainer::${why}`);
  appendStepSummary(`## co-maintainer review\n\n${why}`);
}

type TrustedPull = { number: number; pr: Awaited<ReturnType<typeof getPull>> };

/** The pull request the artifact names, once GitHub agrees it is the fork's
 * one this run started for. Returns nothing when the run is skipped. */
async function trustedPull(
  client: GitHubClient,
  run: ForkRun,
  directory: string,
): Promise<TrustedPull | undefined> {
  if (run.private) {
    skip("Fork pull requests of a private repository are not reviewed.");
    return;
  }
  const pull = (await artifactJson(directory, PULL_FILE)) as ForkPull;
  if (!Number.isInteger(pull?.number) || pull.number <= 0) {
    throw rejected("the artifact names no pull request.");
  }
  const pr = await getPull(client, run.repo, pull.number);
  const head = pr.head ?? {};
  const headRepo = head.repo?.full_name ?? "";
  if (!run.headRepo || headRepo !== run.headRepo || headRepo === run.repo) {
    throw rejected(
      `the artifact names #${pull.number}, which is not the fork pull request this run started for.`,
    );
  }
  if (head.sha !== run.headSha) {
    skip(MOVED);
    return;
  }
  return { number: pull.number, pr };
}

/** The artifact's file list, once it matches the one GitHub lists. Returns
 * nothing once the head has moved. */
async function matchedFiles(
  client: GitHubClient,
  run: ForkRun,
  { number, pr }: TrustedPull,
  directory: string,
): Promise<Json[] | undefined> {
  if (Number(pr.changed_files) > LISTED_FILES_LIMIT) {
    throw rejected(
      `it changes more than ${LISTED_FILES_LIMIT} files and GitHub lists only the first ${LISTED_FILES_LIMIT}.`,
    );
  }
  const artifact = await artifactJson(directory, FILES_FILE);
  const listed = await client.pages<Json>(
    `repos/${run.repo}/pulls/${number}/files`,
  );
  // The list is of the newest head, which may not be this run's any more.
  if ((await headOf(client, run.repo, number)).sha !== run.headSha) {
    skip(MOVED);
    return;
  }
  if (
    !Array.isArray(artifact) ||
    !isDeepStrictEqual(
      JSON.parse(JSON.stringify(forkFiles(artifact))),
      JSON.parse(JSON.stringify(forkFiles(listed))),
    )
  ) {
    throw rejected(
      "the files in the artifact are not the files GitHub lists for it.",
    );
  }
  return artifact;
}

/** The state files and the review guides of the base repository. */
async function stateGuides(
  client: GitHubClient,
  repo: string,
): Promise<Awaited<ReturnType<typeof loadGuides>>> {
  const names = await loadStateFiles(client, repo);
  log(
    "serverless",
    names.length
      ? `using the rules from the ${STATE_BRANCH} branch: ${names.join(", ")}`
      : `no ${STATE_BRANCH} branch with review guides`,
  );
  return await loadGuides(repo);
}

/** Runs the review on the revision the files make. */
async function reviewSummary(
  options: Options,
  run: ForkRun,
  { number, pr }: TrustedPull,
  files: Json[],
  guides: Awaited<ReturnType<typeof loadGuides>>,
  ai: AiProvider,
): Promise<GithubSummaryInput> {
  const footer = hasGuides(guides) ? undefined : INIT_LINE;
  const base = String(pr.base?.ref);
  // The title and the description stay out: a serverless review reads the
  // diff, as it does for a pull request of the repository itself.
  const revision = githubPullRequestToRevision(files, {}, base);
  const title = `co-maintainer review · ${run.repo} · #${number}`;
  const metrics = emptyAiMetrics();
  const started = performance.now();
  const summary: GithubSummaryInput = { title, findings: [], footer };
  if (revision.files.length === 0) return summary;
  const response = await reviewWorkspaceRevision(
    revision,
    options,
    run.headSha,
    async (usage) => {
      addAiMetrics(metrics, usage);
      await recordAiCost(run.repo, "review_local", usage);
    },
    ai,
    (message) => log("review", message),
    {
      allowNoGuides: true,
      // No tools that read a tree: there is no checkout.
      tools: { kind: "bridge", tools: [] },
    },
  );
  assertReadableAnswer(response);
  const { resolved } = finishCarryRun(
    startCarryRun(null, revision, guides.guideBuiltAt),
    revision,
    response,
    run.repo,
  );
  return {
    ...summary,
    findings: humanFindingsFromResolved(resolved, options.reviewBlocking),
    coverage: response.coverage,
    warnings: response.warnings,
    run: summaryFromMetrics(metrics, performance.now() - started),
  };
}

/** Posts the review and returns the step's exit code. */
async function postSummary(
  client: ForkClient,
  run: ForkRun,
  number: number,
  summary: GithubSummaryInput,
): Promise<number> {
  const blocking = summary.findings.some(
    (row) => row.blocking && row.state !== "closed",
  );
  const markdown = githubSummary(summary);
  appendStepSummary(markdown);
  const posted = await post(client, run.repo, number, run.headSha, {
    conclusion: blocking
      ? "failure"
      : summary.warnings?.some((w) => w.code === "unreadable_findings")
        ? "neutral"
        : "success",
    title: blocking ? "A finding blocks" : "No finding blocks",
    markdown,
    annotations: annotationsOf(summary.findings),
  });
  return posted && blocking ? 1 : 0;
}

/** Says on the pull request that the review failed. A refused post is only
 * logged, so the caller throws the failure itself. */
async function postFailure(
  client: ForkClient,
  run: ForkRun,
  number: number,
  error: unknown,
): Promise<void> {
  const cause = maskSecrets(
    error instanceof Error ? error.message : String(error),
  ).text;
  await post(client, run.repo, number, run.headSha, {
    conclusion: "failure",
    title: "Review failed",
    markdown: `## co-maintainer review\n\nReview failed: ${cause.replace(/[\\`*_[\]<>|]/g, "\\$&").slice(0, 500)}`,
    annotations: [],
  }).catch((posting: unknown) => {
    console.error(`Could not post the failure: ${String(posting)}`);
  });
}

/** Reviews the pull request of one `workflow_run` and posts the result.
 * Returns the step's exit code. */
export async function reviewFork(
  client: ForkClient,
  options: Options,
  run: ForkRun,
  directory: string,
  ai: AiProvider,
): Promise<number> {
  const trusted = await trustedPull(client, run, directory);
  if (!trusted) return 0;
  // From here the pull request is the right one, so a failure is said on it
  // too and not only in a log its author does not watch.
  try {
    const files = await matchedFiles(client, run, trusted, directory);
    if (!files) return 0;
    const guides = await stateGuides(client, run.repo);
    const summary = await reviewSummary(
      options,
      run,
      trusted,
      files,
      guides,
      ai,
    );
    return await postSummary(client, run, trusted.number, summary);
  } catch (error) {
    await postFailure(client, run, trusted.number, error);
    throw error;
  }
}

export async function runForkReview(rawArgs: string[]): Promise<void> {
  await withCliLogsToStderr(async () => {
    try {
      const event = JSON.parse(
        await readFile(getEnv("GITHUB_EVENT_PATH") ?? "", "utf8"),
      ) as Json;
      const run = forkRun(event);
      const options = await parseArgs([
        "review",
        run.repo,
        ...filterReviewConfigArgs(rawArgs),
      ]);
      options.useCodegraph = false;
      exitWith(
        await reviewFork(
          new ForkPatClient(getEnv("GITHUB_TOKEN") ?? ""),
          options,
          run,
          getEnv("CM_FORK_ARTIFACT") ?? "",
          aiFor(options),
        ),
      );
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      emitGithubFailure(cause);
      console.error(cause);
      exitWith(error instanceof CliError ? error.exitCode : EXIT_RUNTIME);
    }
  });
}
