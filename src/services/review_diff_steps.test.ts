/** Pins how a review round collects its files: every GitHub call with its body,
 * every log line, the files sent to the model and the error, for each way a
 * round can read the pull request or fail to. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { claimJob, getJob, insertJob } from "../store/jobs.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { GitHubHttpError } from "../github/client.ts";
import { runReviewJob } from "./review.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
} from "../types.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const REPO = "acme/widgets";
const EXPECTED = new URL("./review_diff_steps.expected.json", import.meta.url);

function file(filename: string, marker: string, changes = 2): Json {
  return {
    filename,
    status: "modified",
    patch: `@@ -4 +4 @@\n-old\n+${marker}`,
    additions: 1,
    deletions: 1,
    changes,
  };
}

const C = file("src/c.ts", "markerCharlie()");
const D = file("src/d.ts", "markerDelta()");
const E = file("src/e.ts", "markerEcho()");
const E2 = file("src/e.ts", "markerFoxtrot()");
const COMMENT = file("src/e.ts", "// markerComment");
const LOCK = file("package-lock.json", "markerLock");
const many = (count: number) =>
  Array.from({ length: count }, (_, i) => file(`src/m${i}.ts`, "markerMany()"));

const denied = () => new GitHubHttpError(403, "Forbidden");
const gone = () => new GitHubHttpError(404, "Not Found");
const broken = () => new GitHubHttpError(500, "Server Error");
const limited = () => new GitHubHttpError(403, "rate limit", undefined, true);

/** The second round of a repository: what GitHub answers then. */
type Case = {
  files?: Json[] | Error;
  compare?: Json[] | Error;
  status?: string;
};

const ROUNDS: Record<string, Case> = {
  "compare read": { compare: [E2] },
  "compare has no file": { compare: [] },
  "compare without the status ahead": { compare: [E2], status: "diverged" },
  "compare at the file cap": { compare: many(300) },
  "compare gone": { compare: gone() },
  "compare refused": { compare: denied() },
  "compare rate limited": { compare: limited() },
  "compare fails": { compare: broken() },
  "file list denied after the compare": { compare: [E2], files: denied() },
  "file list fails after the compare": { compare: [E2], files: broken() },
  "file list denied after an unread compare": {
    compare: gone(),
    files: denied(),
  },
  "mostly new": { compare: [C, D] },
  "only comments": { compare: [COMMENT], files: [C, D, COMMENT] },
  "only excluded files": { compare: [LOCK], files: [C, D, E, LOCK] },
  "large pull request": { compare: [E2], files: [...many(20), E2] },
  "large pull request rewritten": {
    compare: [E2],
    files: [...many(20), E2],
    status: "behind",
  },
};

class Fake implements GitHubClient {
  calls: unknown[] = [];
  head: string;
  round: Case;

  constructor(head: string, round: Case) {
    this.head = head;
    this.round = round;
  }

  private answer<T>(method: string, endpoint: string, body?: unknown) {
    this.calls.push(
      body === undefined ? [method, endpoint] : [method, endpoint, body],
    );
    let value: unknown = { id: 9001 };
    if (method === "pages") value = [];
    if (endpoint === `repos/${REPO}/pulls/1`) {
      value = {
        number: 1,
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: REPO } },
        base: { sha: "base1", ref: "main" },
      };
    }
    if (endpoint === `repos/${REPO}/pulls/1/files`) {
      value = this.round.files ?? [C, D, this.head === "head1" ? E : E2];
    }
    if (endpoint.includes("/compare/")) {
      const compare = this.round.compare ?? [];
      value =
        compare instanceof Error
          ? compare
          : { files: compare, status: this.round.status ?? "ahead" };
    }
    return value instanceof Error
      ? Promise.reject(value)
      : Promise.resolve(value as T);
  }

  request<T>(endpoint: string): Promise<T> {
    return this.answer<T>("request", endpoint);
  }
  pages<T>(endpoint: string): Promise<T[]> {
    return this.answer<T[]>("pages", endpoint);
  }
  write<T>(endpoint: string, body: unknown): Promise<T> {
    return this.answer<T>("write", endpoint, body);
  }
  createCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    return this.answer<T>("createCheckRun", endpoint, body);
  }
  updateCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    return this.answer<T>("updateCheckRun", endpoint, body);
  }
}

class Ai implements AiProvider {
  requests: AiRequest[] = [];
  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(structuredClone(request));
    return Promise.resolve({
      text: '{"findings":[]}',
      tokensIn: 1,
      tokensOut: 1,
      provider: "openrouter",
      model: "test",
    });
  }
}

/** Times, durations and random ids differ between runs, the version between
 * releases. */
function steady(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>")
      .replace(/\b\d+(\.\d+)? ?(ms|s)\b/g, "<duration>")
      .replace(/(co-maintainer version: )\d+\.\d+\.\d+/g, "$1<version>"),
  );
}

async function round(id: string, github: Fake) {
  const args = { trigger: id === "job-1" ? "opened" : "synchronize" };
  insertJob({ id, type: "review", repo: REPO, prNumber: 1, args });
  claimJob(id);
  const logs: string[] = [];
  const ai = new Ai();
  let error: string | undefined;
  try {
    await runReviewJob(
      getJob(id)!,
      (level, text) => logs.push(`${level} ${text}`),
      github,
      ai,
    );
  } catch (thrown) {
    error = String(thrown);
  }
  const row = getReviewByJobId(id);
  return {
    calls: github.calls,
    logs,
    error,
    scope: row?.scope,
    status: row?.status,
    requests: createHash("sha256")
      .update(JSON.stringify(steady(ai.requests)))
      .digest("hex"),
    sent: [...new Set(JSON.stringify(ai.requests).match(/marker\w+/g))],
  };
}

async function inRepo<T>(scope: "incremental" | "smart", fn: () => Promise<T>) {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  // One try per resource: a failed set up or clean up still releases the others.
  try {
    try {
      setEnv("CM_APP_DB", `${dir}/app.db`);
      setEnv("CM_REPOS_DIR", `${dir}/repos`);
      setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
      const offline = offlineEnv(dir);
      try {
        await mkdirPath(`${dir}/repos/${REPO}`, { recursive: true });
        await writeTextFile(
          `${dir}/config.json`,
          JSON.stringify({
            repos: { [REPO]: { reviewExcludeGlobs: ["package-lock.json"] } },
          }),
        );
        await writeTextFile(
          `${dir}/repos/${REPO}/PR_REVIEW_GUIDE.md`,
          "# guide\nKeep helpers honest.\n",
        );
        await openAppDb();
        activateRepo(REPO, 7);
        updateRepoSettings(REPO, { review_scope: scope });
        markKnowledgeBuilt(REPO, "base1");
        const result = await fn();
        assert.deepEqual(offline.fetched, [], "the test used the network");
        return result;
      } finally {
        try {
          closeAppDb();
        } finally {
          offline.restore();
        }
      }
    } finally {
      names.forEach((name, index) => {
        const value = originals[index];
        if (value === undefined) deleteEnv(name);
        else setEnv(name, value);
      });
    }
  } finally {
    await removePath(dir, { recursive: true });
  }
}

test("a review round collects its files with the same calls, logs and errors", async () => {
  const actual: Record<string, unknown> = {};
  for (const scope of ["incremental", "smart"] as const) {
    for (const [name, answers] of Object.entries(ROUNDS)) {
      actual[`${scope}: ${name}`] = await inRepo(scope, async () => {
        await round("job-1", new Fake("head1", {}));
        return steady(await round("job-2", new Fake("head2", answers)));
      });
    }
  }
  for (const [name, files] of Object.entries({
    read: [C, D],
    denied: denied(),
    gone: gone(),
    "rate limited": limited(),
    fails: broken(),
  })) {
    actual[`first round, file list ${name}`] = await inRepo("smart", async () =>
      steady(await round("job-1", new Fake("head1", { files }))),
    );
  }
  // Compared as text, so the order of the fields in a body counts too.
  const expected: unknown = JSON.parse(readFileSync(EXPECTED, "utf8"));
  assert.equal(
    JSON.stringify(actual, null, 1),
    JSON.stringify(expected, null, 1),
  );
});
