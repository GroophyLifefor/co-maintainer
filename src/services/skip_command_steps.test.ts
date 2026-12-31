/** Every `/co-maintainer` skip command pinned as one trace: the GitHub calls
 * with their whole bodies and the log lines, in order, against a committed
 * file, with the writes that fail. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { getJob, insertJob } from "../store/jobs.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { insertFinding, setFindingPosted } from "../store/findings.ts";
import { prReviewsOff } from "../store/subjects.ts";
import { runSkipJob, type SkipJobArgs } from "./skip_commands.ts";
import type { GitHubClient } from "../types.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const HEAD = "a".repeat(40);
const REPO = "acme/widgets";

async function withTempDb(fn: () => Promise<void>): Promise<void> {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    activateRepo(REPO, 7);
    await fn();
  } finally {
    try {
      await closeAppDb();
    } finally {
      if (original === undefined) deleteEnv("CM_APP_DB");
      else setEnv("CM_APP_DB", original);
      await removePath(dir, { recursive: true });
    }
  }
}

type World = {
  head?: string;
  /** Method names that throw. */
  fail?: string[];
  /** Method names this client does not have. */
  without?: ("write" | "patch" | "createCheckRun")[];
};

function tracingGithub(trace: unknown[], world: World): GitHubClient {
  const call = <T>(method: string, result: unknown, ...what: unknown[]) => {
    trace.push([method, ...what]);
    if (world.fail?.includes(method)) {
      return Promise.reject(new Error(`${method} failed`));
    }
    return Promise.resolve(result as T);
  };
  const client: GitHubClient = {
    request: <T>(endpoint: string) =>
      call<T>(
        "request",
        { number: 3, head: { sha: world.head ?? HEAD } },
        endpoint,
      ),
    pages: <T>(endpoint: string) => call<T[]>("pages", [], endpoint),
    write: <T>(endpoint: string, body: unknown) =>
      call<T>("write", { id: 1 }, endpoint, body),
    patch: <T>(endpoint: string, body: unknown) =>
      call<T>("patch", {}, endpoint, body),
    createCheckRun: <T>(endpoint: string, body: unknown) =>
      call<T>("createCheckRun", { id: 5 }, endpoint, {
        ...(body as object),
        completed_at: "<now>",
      }),
  };
  for (const method of world.without ?? []) delete client[method];
  return client;
}

async function run(args: SkipJobArgs | object, world: World = {}) {
  const id = crypto.randomUUID();
  insertJob({ id, type: "skip", repo: REPO, prNumber: 3, args });
  const trace: unknown[] = [];
  try {
    await runSkipJob(
      getJob(id)!,
      (level, message) => trace.push(["log", level, message]),
      tracingGithub(trace, world),
    );
  } catch (error) {
    trace.push(["throws", (error as Error).message]);
  }
  return trace;
}

function review(status: string, note?: string): string {
  const id = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  insertJob({ id: jobId, type: "review", repo: REPO, prNumber: 3 });
  insertReview({
    id,
    repo: REPO,
    prNumber: 3,
    jobId,
    headSha: HEAD,
    baseSha: "b".repeat(40),
    scope: "full",
    model: "m",
  });
  setReviewStatus(id, status, note ? { note_comment_id: note } : {});
  return jobId;
}

function postedFinding(): void {
  const reviewJob = crypto.randomUUID();
  insertJob({ id: reviewJob, type: "review", repo: REPO, prNumber: 3 });
  insertReview({
    id: "r-finding",
    repo: REPO,
    prNumber: 3,
    jobId: reviewJob,
    headSha: HEAD,
    baseSha: "b".repeat(40),
    scope: "full",
    model: "m",
  });
  insertFinding({
    id: "f1",
    reviewId: "r-finding",
    severity: "blocking",
    path: "src/a.ts",
    title: "A finding",
    bodyMd: "body",
  });
  setFindingPosted("f1", "900");
}

test("skip commands keep their GitHub calls, bodies and log lines", async () => {
  const got: Record<string, unknown> = {};
  const scene = async (name: string, fn: () => Promise<unknown>) => {
    await withTempDb(async () => {
      got[name] = await fn();
    });
  };
  const commit: SkipJobArgs = { command: "skip-this-commit", by: "owner" };
  const pr: SkipJobArgs = { command: "skip-this-pr", by: "owner" };
  const off: SkipJobArgs = { command: "pr-off", by: null };
  const on: SkipJobArgs = { command: "reviews-on", by: null };
  const dismiss: SkipJobArgs = {
    command: "dismiss",
    by: "owner",
    targetCommentId: "900",
    reason: "accepted",
  };

  await scene("no head commit", () => run(commit, { head: "" }));
  await scene("pull request read fails", () =>
    run(commit, { fail: ["request"] }),
  );
  await scene("unknown command", () => run({ command: "nope", by: null }));

  await scene("commit: no review", () => run(commit));
  await scene("commit: nothing to skip, cannot post", () =>
    run(commit, { without: ["write"] }),
  );
  await scene("commit: note edited", () => {
    review("failed", "4242");
    return run(commit);
  });
  await scene("commit: note edit fails", () => {
    review("failed", "4242");
    return run(commit, { fail: ["patch"] });
  });
  await scene("commit: client cannot edit", () => {
    review("failed", "4242");
    return run(commit, { without: ["patch"] });
  });
  await scene("commit: no note, no check runs", () => {
    review("failed");
    return run(commit, { without: ["createCheckRun"] });
  });
  await scene("commit: check run fails", () => {
    review("failed", "4242");
    return run(commit, { fail: ["createCheckRun"] });
  });
  await scene("commit: comment fails", () => {
    review("failed");
    return run(commit, { fail: ["write"] });
  });

  await scene("pr: twice, a waiting review is canceled", async () => {
    const jobId = review("posted");
    const first = await run(pr);
    return [
      first,
      getJob(jobId)?.status,
      getJob(jobId)?.cancel_reason,
      prReviewsOff(REPO, 3)?.by,
      await run(pr),
    ];
  });
  await scene("pr: unnamed", () => run({ command: "skip-this-pr", by: null }));
  await scene("pr: check run fails, reviews stay off", async () => [
    await run(pr, { fail: ["createCheckRun"] }),
    prReviewsOff(REPO, 3)?.by,
  ]);
  await scene("pr: comment fails", () => run(pr, { fail: ["write"] }));

  await scene("pr-off", () => run(off));
  await scene("pr-off: given head", () =>
    run({ ...off, headSha: "c".repeat(40) }, { head: "" }),
  );
  await scene("pr-off: check run fails", () =>
    run(off, { fail: ["createCheckRun"] }),
  );
  await scene("reviews-on", () => run(on));
  await scene("reviews-on: comment fails", () => run(on, { fail: ["write"] }));

  await scene("dismiss: no target", () =>
    run({ command: "dismiss", by: "owner" }),
  );
  await scene("dismiss: no finding", () => run(dismiss));
  await scene("dismiss: no finding, cannot post", () =>
    run(dismiss, { without: ["write"] }),
  );
  await scene("dismiss: closed, then already closed", async () => {
    postedFinding();
    return [await run(dismiss), await run(dismiss)];
  });
  await scene("dismiss: unnamed, no reason", () => {
    postedFinding();
    return run({ command: "dismiss", by: null, targetCommentId: "900" });
  });
  await scene("dismiss: reply fails", () => {
    postedFinding();
    return run(dismiss, { fail: ["write"] });
  });

  const expected = new URL(
    "./skip_command_steps.expected.json",
    import.meta.url,
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(got)),
    JSON.parse(readFileSync(expected, "utf8")),
  );
});
