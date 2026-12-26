/** The tools of the co-maintainer MCP, answered by a co-maintainer server
 * through its read endpoints (`/api/remote/mcp/`). The host and token are the
 * ones remote review uses. A refusal, such as the feature turned off or a token
 * without `mcp:read`, comes back as the server's own message: nothing here falls
 * back to the reviews on this computer. */
import { readConfig } from "../config.ts";
import { baseUrl, remoteFromEnv } from "../remote/http.ts";
import { readBoundedBytes } from "../remote/server/body.ts";
import { stripControlChars } from "../util/sanitize.ts";
import { TOOLS as LOCAL_TOOLS, ToolError } from "./local_reviews.ts";
import type { Tool } from "./local_reviews.ts";

type Args = Record<string, unknown>;
type Json = Record<string, unknown>;

/** A refusal from the server, with the code of its error body. */
class RefusedError extends ToolError {
  code: string | undefined;
  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

/** The largest answer read from the server. A review's findings and a guide's
 * rules are far below this, and a bigger body is read no further, so a wrong
 * or hostile host cannot fill the memory of the editor's MCP process. */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export type RemoteSource = { host: string; token: string };

/** The server the CLI is set up for, read the way `review --remote` reads it:
 * `CM_REMOTE_HOST` and `CM_REMOTE_TOKEN` first, then the config. Both are
 * needed. With only one of them there is no server to read from. */
export function configuredServer(): RemoteSource | undefined {
  const config = readConfig();
  const fromEnv = remoteFromEnv();
  const host = fromEnv.host ?? config.remoteHost;
  const token = fromEnv.token ?? config.remoteToken;
  return host && token ? { host, token } : undefined;
}

function repoArgument(args: Args): string {
  const repo = args.repo;
  if (
    typeof repo !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
  ) {
    throw new ToolError("repo: must look like owner/repo");
  }
  return repo;
}

/** The server keeps reviews of pull requests only. */
function prArgument(args: Args, required: boolean): number | undefined {
  const { pr, branch } = args;
  if (pr !== undefined && branch !== undefined) {
    throw new ToolError("pass exactly one of pr or branch");
  }
  if (branch !== undefined) {
    throw new ToolError(
      "The server keeps reviews of pull requests only. Pass pr, or run co-maintainer mcp --local to read the reviews of branches on this computer.",
    );
  }
  if (pr === undefined) {
    if (required) throw new ToolError("pass exactly one of pr or branch");
    return undefined;
  }
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) {
    throw new ToolError("pr: must be a positive number");
  }
  return pr;
}

/** One GET to the server. Any answer but 200 is the server's message as the
 * tool's error. */
async function read(source: RemoteSource, path: string): Promise<Json> {
  const url = `${baseUrl(source.host)}/api/remote/mcp/${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${source.token}` },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolError(
      `Could not reach the server at ${baseUrl(source.host)}: ${message}`,
    );
  }
  const bounded = await readBoundedBytes(response, MAX_ANSWER_BYTES);
  if (!bounded.ok) {
    throw new ToolError(
      `The server at ${baseUrl(source.host)} sent an answer larger than ${MAX_ANSWER_BYTES / 1024 / 1024} MiB, so it was not read.`,
    );
  }
  const text = new TextDecoder().decode(bounded.bytes);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const error = (
      body as { error?: { message?: unknown; code?: unknown } } | undefined
    )?.error;
    const message =
      typeof error?.message === "string" && error.message
        ? error.message
        : `${response.status} ${response.statusText}`.trim();
    throw new RefusedError(
      `The server at ${baseUrl(source.host)} refused: ${stripControlChars(message)}`,
      typeof error?.code === "string" ? error.code : undefined,
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ToolError(
      `The server at ${baseUrl(source.host)} sent an answer that is not JSON.`,
    );
  }
  return body as Json;
}

function query(params: Record<string, string | number>): string {
  return new URLSearchParams(
    Object.entries(params).map(([key, value]) => [key, String(value)]),
  ).toString();
}

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function orNull(value: unknown): unknown {
  return value === undefined ? null : value;
}

/** The fields the local source answers with, taken from the server's answer.
 * A server can send more (the review round, its own review settings), and
 * they are left out, so an agent sees one shape whichever source answers. */
function head(body: Json, pr: unknown) {
  const review = object(body.review);
  return {
    schemaVersion: body.schemaVersion,
    repo: { fullName: object(body.repo).fullName },
    pr,
    review: {
      headSha: orNull(review.headSha),
      createdAt: orNull(review.createdAt),
    },
  };
}

function summary(value: unknown) {
  const finding = object(value);
  return {
    id: finding.id,
    severity: finding.severity,
    title: finding.title,
    path: finding.path,
    lineFrom: finding.lineFrom,
    lineTo: finding.lineTo,
    state: finding.state,
  };
}

/** A pull request the server has no posted review of is an error, as it is
 * for the local source. */
async function listFindings(source: RemoteSource, args: Args) {
  const repo = repoArgument(args);
  const pr = prArgument(args, true)!;
  const body = await read(source, `findings?${query({ repo, pr })}`);
  if (!body.review) {
    throw new ToolError(
      `No review of pull request #${pr} of ${repo} on the server at ${baseUrl(source.host)}.`,
    );
  }
  const findings = Array.isArray(body.findings) ? body.findings : [];
  return {
    ...head(body, body.pr),
    findings: findings
      .map(summary)
      .filter((finding) => finding.state !== "closed"),
  };
}

/** Only an open finding is answered, as on the local source: a closed one, or
 * one the server does not know, is the same error. */
async function getFinding(source: RemoteSource, args: Args) {
  const repo = repoArgument(args);
  const pr = prArgument(args, false);
  const { id } = args;
  if (typeof id !== "string" || !id) {
    throw new ToolError("id: must be a finding id from list_findings");
  }
  const missing = new ToolError(`No open finding ${id} in this review.`);
  let body: Json;
  try {
    body = await read(
      source,
      `findings/${encodeURIComponent(id)}?${query({ repo })}`,
    );
  } catch (error) {
    if (error instanceof RefusedError && error.code === "not_found") {
      throw missing;
    }
    throw error;
  }
  const finding = object(body.finding);
  if ((pr !== undefined && body.pr !== pr) || finding.state === "closed") {
    throw missing;
  }
  return {
    ...head(body, body.pr),
    finding: {
      ...summary(finding),
      body: finding.body,
      suggestion: orNull(finding.suggestion),
      references: Array.isArray(finding.references) ? finding.references : [],
    },
  };
}

async function getRepoRules(source: RemoteSource, args: Args) {
  const body = await read(
    source,
    `rules?${query({ repo: repoArgument(args) })}`,
  );
  const settings = object(body.settings);
  return {
    schemaVersion: body.schemaVersion,
    repo: { fullName: object(body.repo).fullName },
    guideBuiltAt: orNull(body.guideBuiltAt),
    rules: Array.isArray(body.rules) ? body.rules : [],
    settings: {
      reviewBlocking: settings.reviewBlocking ?? "model",
      reviewEvent: settings.reviewEvent ?? "auto",
      reviewSystemPrompt: orNull(settings.reviewSystemPrompt),
    },
  };
}

const RUNS: Record<
  string,
  (source: RemoteSource, args: Args) => Promise<unknown>
> = {
  list_findings: listFindings,
  get_finding: getFinding,
  get_repo_rules: getRepoRules,
};

const DESCRIPTIONS: Record<string, string> = {
  list_findings:
    "The open findings of the newest co-maintainer review of a pull request, as the team's co-maintainer server holds them.",
  get_finding:
    "One open finding from the team's co-maintainer server, with its full text and its fix suggestion, when it has one.",
  get_repo_rules:
    "The repository's review rules and review settings, from the team's co-maintainer server.",
};

/** The same three tools with the same arguments as the local ones, answered by
 * the server. */
export function serverTools(source: RemoteSource): Tool[] {
  return LOCAL_TOOLS.map((tool) => ({
    ...tool,
    description: DESCRIPTIONS[tool.name] ?? tool.description,
    run: (args: Args) => RUNS[tool.name]!(source, args),
  }));
}
