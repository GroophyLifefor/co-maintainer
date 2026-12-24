/** Tags a release after it is published.
 *
 *   node scripts/tag_release.ts [--dry-run]
 *
 * `publish.yml` runs this once the npm package and the image are both out. It
 * creates `v<version>` on the commit that triggered the workflow and, for a
 * stable version, moves the tag for its major (`v0`) to the newest stable
 * release, so a workflow that says `@v0` follows every stable release. The
 * logic is a pure function so it can be tested without GitHub, and the GitHub
 * calls are a thin layer over REST.
 *
 * Reads GITHUB_REPOSITORY, GITHUB_SHA and GITHUB_TOKEN (and GITHUB_API_URL on a
 * GitHub Enterprise server) from the environment, and the version from the
 * package.json in the working directory. */
import { readFileSync } from "node:fs";

export type Tag = { name: string; sha: string };

export type TagStep =
  | { kind: "create"; name: string; sha: string }
  | { kind: "move"; name: string; sha: string }
  | { kind: "skip"; name: string; reason: string };

type Parsed = {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
};

const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?$/;
const STABLE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseVersion(version: string): Parsed {
  const match = VERSION.exec(version);
  if (!match) {
    throw new Error(
      `"${version}" is not a release version like 1.2.3 or 1.2.3-beta.1`,
    );
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] !== undefined,
  };
}

/** Numeric, so 0.10.0 is newer than 0.9.0. */
function compare(a: Parsed, b: Parsed): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** What to do for `version` released from `sha`, given the tags that exist.
 *
 * The moving tag is pointed at the newest stable release of its major, not at
 * this one, so re-running an old release never moves it backwards. */
export function planTags(input: {
  version: string;
  sha: string;
  existing: Tag[];
}): TagStep[] {
  const version = parseVersion(input.version);
  const byName = new Map(input.existing.map((tag) => [tag.name, tag.sha]));
  const versionTag = `v${input.version}`;
  const versionSha = byName.get(versionTag);
  const steps: TagStep[] = [];
  if (versionSha === undefined) {
    steps.push({ kind: "create", name: versionTag, sha: input.sha });
  } else {
    steps.push({
      kind: "skip",
      name: versionTag,
      reason:
        versionSha === input.sha
          ? "already at this commit"
          : `already exists at ${versionSha.slice(0, 7)}, left alone`,
    });
  }
  if (version.prerelease) return steps;

  const newest = { version, sha: versionSha ?? input.sha };
  for (const tag of input.existing) {
    const match = STABLE_TAG.exec(tag.name);
    if (!match) continue;
    const other: Parsed = {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      prerelease: false,
    };
    if (other.major === version.major && compare(other, newest.version) > 0) {
      newest.version = other;
      newest.sha = tag.sha;
    }
  }
  const moving = `v${version.major}`;
  const current = byName.get(moving);
  if (current === undefined) {
    steps.push({ kind: "create", name: moving, sha: newest.sha });
  } else if (current !== newest.sha) {
    steps.push({ kind: "move", name: moving, sha: newest.sha });
  } else {
    steps.push({ kind: "skip", name: moving, reason: "already current" });
  }
  return steps;
}

/** How long one request may take, how often it is tried in total, and the
 * pause before the next try. */
export const REQUEST_LIMIT_MS = 30_000;
export const REQUEST_ATTEMPTS = 3;
export const RETRY_PAUSE_MS = 2_000;

export type GithubOptions = {
  repo: string;
  token: string;
  apiUrl?: string;
  fetch?: typeof fetch;
  limitMs?: number;
  pauseMs?: number;
};

export class GithubError extends Error {
  status: number | undefined;
  attempts: number;
  constructor(message: string, status: number | undefined, attempts: number) {
    super(message);
    this.status = status;
    this.attempts = attempts;
  }
}

/** One GitHub REST call for one repository, answering with the parsed body.
 * A timeout, a network error, HTTP 429 and HTTP 5xx are tried again. Every
 * other failing status is thrown at once. */
export function githubClient(options: GithubOptions, userAgent: string) {
  const api = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const call = options.fetch ?? fetch;
  const limitMs = options.limitMs ?? REQUEST_LIMIT_MS;
  const pauseMs = options.pauseMs ?? RETRY_PAUSE_MS;
  return async function request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), limitMs);
      let status: number | undefined;
      let cause: string;
      try {
        const response = await call(`${api}/repos/${options.repo}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${options.token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": userAgent,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: abort.signal,
        });
        // The limit covers the body too, so it is read before the timer stops.
        const text = await response.text();
        if (response.ok) {
          return text === "" ? undefined : (JSON.parse(text) as unknown);
        }
        status = response.status;
        let message = response.statusText;
        try {
          message = String(
            (JSON.parse(text) as { message?: string }).message ?? message,
          );
        } catch {
          // keep the status text
        }
        cause = `${status} ${message}`;
      } catch (error) {
        if (abort.signal.aborted) {
          cause = `no answer within ${limitMs / 1000} seconds`;
        } else {
          const { message, cause: inner } = error as Error;
          cause =
            inner instanceof Error ? `${message}: ${inner.message}` : message;
        }
      } finally {
        clearTimeout(timer);
      }
      const retry = status === undefined || status === 429 || status >= 500;
      if (!retry || attempt === REQUEST_ATTEMPTS) {
        throw new GithubError(
          `GitHub ${method} ${path} failed: ${cause}`,
          status,
          attempt,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  };
}

/** Runs a write. A write that was tried again may have reached GitHub the first
 * time, so its failure counts as done when `asPlanned` finds the result there. */
export async function writeOnce(
  write: () => Promise<unknown>,
  asPlanned: () => Promise<boolean>,
): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof GithubError) || error.attempts === 1) throw error;
    if (!(await asPlanned().catch(() => false))) throw error;
  }
}

export type Refs = {
  list(): Promise<Tag[]>;
  create(name: string, sha: string): Promise<void>;
  move(name: string, sha: string): Promise<void>;
};

/** The tag refs of one repository over the GitHub REST API. */
export function githubRefs(options: GithubOptions): Refs {
  const request = githubClient(options, "co-maintainer-tag-release");
  const at = (name: string, sha: string) => async () => {
    const ref = (await request("GET", `/git/ref/tags/${name}`)) as {
      object: { sha: string };
    };
    return ref.object.sha === sha;
  };
  return {
    async list() {
      // matching-refs answers with every match and ignores paging.
      const refs = (await request("GET", "/git/matching-refs/tags/v")) as {
        ref: string;
        object: { sha: string };
      }[];
      return refs.map((ref) => ({
        name: ref.ref.replace(/^refs\/tags\//, ""),
        sha: ref.object.sha,
      }));
    },
    async create(name, sha) {
      await writeOnce(
        () => request("POST", "/git/refs", { ref: `refs/tags/${name}`, sha }),
        at(name, sha),
      );
    },
    async move(name, sha) {
      await writeOnce(
        () => request("PATCH", `/git/refs/tags/${name}`, { sha, force: true }),
        at(name, sha),
      );
    },
  };
}

/** Does what the plan says and returns one line per step, for the log. */
export async function applyPlan(
  refs: Refs,
  steps: TagStep[],
  options: { dryRun?: boolean } = {},
): Promise<string[]> {
  const lines: string[] = [];
  for (const step of steps) {
    if (step.kind === "skip") {
      lines.push(`${step.name}: ${step.reason}`);
      continue;
    }
    const verb = step.kind === "create" ? "create" : "move";
    lines.push(
      `${step.name}: ${options.dryRun ? "would " : ""}${verb} at ${step.sha.slice(0, 7)}`,
    );
    if (options.dryRun) continue;
    if (step.kind === "create") await refs.create(step.name, step.sha);
    else await refs.move(step.name, step.sha);
  }
  return lines;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  const version = (
    JSON.parse(readFileSync("package.json", "utf8")) as { version: string }
  ).version;
  const sha = required("GITHUB_SHA");
  const refs = githubRefs({
    repo: required("GITHUB_REPOSITORY"),
    token: required("GITHUB_TOKEN"),
    apiUrl: process.env.GITHUB_API_URL,
  });
  const steps = planTags({ version, sha, existing: await refs.list() });
  const lines = await applyPlan(refs, steps, {
    dryRun: process.argv.includes("--dry-run"),
  });
  for (const line of lines) console.log(line);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
