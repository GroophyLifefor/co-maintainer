/** One review of the whole pull request on a repository that reviews only
 * what changed: it reads every file at the current head, clears what earlier
 * rounds left out, leaves the repository's scope as it is, and the next push
 * is reviewed incrementally again. A review that does not approve because
 * something is not covered links to the pull request's page. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  getRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { claimJob, getJob, insertJob, setJobStatus } from "../store/jobs.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { prCoverageGaps } from "../store/subjects.ts";
import { GitHubHttpError } from "../github/client.ts";
import { enqueue } from "./jobs.ts";
import { enqueueManualReview, roundArgs, runReviewJob } from "./review.ts";
import { retryRows, retryTarget } from "./activity_actions.ts";
import { prDetail } from "./dashboard.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
} from "../types.ts";
import type { JobRow } from "../store/rows.ts";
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

const SERVER = "https://reviews.example.com/github/webhook";
const PAGE = "https://reviews.example.com/repos/acme/widgets/pulls/1";

const REPO = "acme/widgets";

async function withRepo(
  scope: "incremental" | "whole-pr" | "smart",
  fn: () => Promise<void>,
  webhookUrl: string | undefined = SERVER,
): Promise<void> {
  const names = [
    "CM_APP_DB",
    "CM_REPOS_DIR",
    "CM_CONFIG_PATH",
    "CM_WEBHOOK_URL",
  ];
  const originals = names.map((name) => getEnv(name));
  // Each cleanup step runs even when setup or an earlier step failed.
  const errors: unknown[] = [];
  const cleanups: Array<() => unknown> = [
    () =>
      names.forEach((name, index) => {
        const value = originals[index];
        if (value === undefined) deleteEnv(name);
        else setEnv(name, value);
      }),
  ];
  try {
    const dir = tempDirSync();
    cleanups.unshift(() => removePath(dir, { recursive: true }));
    setEnv("CM_APP_DB", `${dir}/app.db`);
    setEnv("CM_REPOS_DIR", `${dir}/repos`);
    setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
    if (webhookUrl) setEnv("CM_WEBHOOK_URL", webhookUrl);
    else deleteEnv("CM_WEBHOOK_URL");
    const offline = offlineEnv(dir);
    cleanups.unshift(() => offline.restore());
    await mkdirPath(`${dir}/repos/${REPO}`, { recursive: true });
    await writeTextFile(
      `${dir}/config.json`,
      JSON.stringify({ coMaintainerMcpAccess: true }),
    );
    await writeTextFile(
      `${dir}/repos/${REPO}/PR_REVIEW_GUIDE.md`,
      "# guide\nKeep helpers honest.\n",
    );
    cleanups.unshift(() => closeAppDb());
    await openAppDb();
    activateRepo(REPO, 7);
    updateRepoSettings(REPO, { review_scope: scope });
    markKnowledgeBuilt(REPO, "base1");
    await fn();
    assert.deepEqual(offline.fetched, [], "the test used the network");
  } catch (error) {
    errors.push(error);
  }
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  // The test's own failure comes first, and a cleanup failure is reported too.
  if (errors.length > 0) throw errors[0];
}

/** A file whose patch carries `marker`, so a model request shows whether the
 * file was sent. */
function file(filename: string, marker: string): Json {
  return {
    filename,
    status: "modified",
    patch: `@@ -4 +4 @@\n-old\n+${marker}`,
    additions: 1,
    deletions: 1,
    changes: 2,
  };
}

const BLOCKING = JSON.stringify({
  findings: [
    {
      severity: "P0",
      blocking: true,
      path: "src/c.ts",
      lineFrom: 4,
      lineTo: 4,
      title: "Charlie drops the retry",
      body: "The retry is gone.",
    },
  ],
});

const C = file("src/c.ts", "markerCharlie()");
const D = file("src/d.ts", "markerDelta()");
const E = file("src/e.ts", "markerEcho()");
/** `src/e.ts` as a later push left it. */
const E2 = file("src/e.ts", "markerFoxtrot()");

/** What one comparison of two commits answers: its files, or an error. */
type Compare = Json[] | Error;

class FakeGithub implements GitHubClient {
  writes: { endpoint: string; body: Json }[] = [];
  checkUpdates: Json[] = [];
  head: string;
  files: Json[];
  compares: Record<string, Compare>;
  /** What a comparison says of the two heads. */
  compareStatus = "ahead";
  /** The repository the pull request's head is in. */
  headRepo = REPO;

  constructor(
    head: string,
    files: Json[],
    compares: Record<string, Compare> = {},
  ) {
    this.head = head;
    this.files = files;
    this.compares = compares;
  }

  /** The pull request comes from a fork. */
  fromFork(): this {
    this.headRepo = "someone/widgets";
    return this;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint === `repos/${REPO}/pulls/1`) {
      return Promise.resolve({
        number: 1,
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: this.headRepo } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    const range = endpoint.split(`repos/${REPO}/compare/`)[1];
    const compare = range ? this.compares[range] : undefined;
    if (compare instanceof Error) return Promise.reject(compare);
    if (compare) {
      return Promise.resolve({
        files: compare,
        status: this.compareStatus,
      } as T);
    }
    return Promise.reject(new Error(`unexpected request ${endpoint}`));
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint === `repos/${REPO}/pulls/1/files`) {
      return Promise.resolve(this.files as T[]);
    }
    return Promise.resolve([]);
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    this.writes.push({ endpoint, body: body as Json });
    return Promise.resolve({ id: 1000 + this.writes.length } as T);
  }

  createCheckRun<T>(): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(_endpoint: string, body: unknown): Promise<T> {
    this.checkUpdates.push(body as Json);
    return Promise.resolve({ id: 9001 } as T);
  }

  reviews(): Json[] {
    return this.writes
      .filter((write) => write.endpoint.endsWith("/pulls/1/reviews"))
      .map((write) => write.body);
  }

  review(): Json {
    const posted = this.reviews();
    assert.equal(posted.length, 1, JSON.stringify(this.writes));
    return posted[0]!;
  }

  event(): string {
    return String(this.review().event);
  }

  body(): string {
    return String(this.review().body);
  }

  conclusion(): string {
    const done = this.checkUpdates.filter(
      (item) => item.status === "completed",
    );
    const last = done.at(-1);
    assert.ok(last, "the check run was never completed");
    return String(last.conclusion);
  }

  /** Everything a person can read of this round on GitHub. */
  said(): string {
    const checks = this.checkUpdates.map((item) => {
      const output = (item.output ?? {}) as Json;
      return `${String(output.title ?? "")}\n${String(output.summary ?? "")}`;
    });
    const bodies = this.writes.map((write) => String(write.body.body ?? ""));
    return [...bodies, ...checks].join("\n");
  }
}

const CLEAN = '{"findings":[]}';
class RecordingAi implements AiProvider {
  requests: AiRequest[] = [];
  private answer: string;
  constructor(answer: string) {
    this.answer = answer;
  }

  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(structuredClone(request));
    return Promise.resolve({
      text: this.answer,
      tokensIn: 1,
      tokensOut: 1,
      provider: "openrouter",
      model: "test",
    });
  }

  sent(): string {
    return JSON.stringify(this.requests);
  }
}

type Round = { github: FakeGithub; ai: RecordingAi; id: string };

async function review(
  id: string,
  github: FakeGithub,
  answer = CLEAN,
  args: Record<string, unknown> = {
    trigger: id === "job-1" ? "opened" : "synchronize",
  },
): Promise<Round> {
  insertJob({ id, type: "review", repo: REPO, prNumber: 1, args });
  // Claimed, so the next round can be queued for the same pull request.
  claimJob(id);
  const job: JobRow = {
    id,
    type: "review",
    repo: REPO,
    pr_number: 1,
    status: "running",
    args: JSON.stringify(args),
    delivery_id: null,
    queue_key: null,
    attempt: 0,
    created_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
    error: null,
    superseded_by: null,
    cancel_reason: null,
  };
  const ai = new RecordingAi(answer);
  await runReviewJob(job, () => {}, github, ai);
  return { github, ai, id };
}

const FULL = { trigger: "manual", full: true };

/** Round 1 reads C, round 2 cannot read the changes since head1. */
async function withGap(): Promise<void> {
  await review("job-1", new FakeGithub("head1", [C]));
  await review(
    "job-2",
    new FakeGithub("head2", [C, D], {
      "head1...head2": new GitHubHttpError(404, "Not Found"),
    }),
  );
  assert.ok(prCoverageGaps(REPO, 1).length > 0);
}

test("one full review reads every file at the current head and clears the record", async () => {
  await withRepo("incremental", async () => {
    await withGap();
    const full = await review(
      "job-3",
      new FakeGithub("head2", [C, D]),
      CLEAN,
      FULL,
    );
    assert.match(full.ai.sent(), /markerCharlie/);
    assert.match(full.ai.sent(), /markerDelta/);
    const row = getReviewByJobId("job-3")!;
    assert.equal(row.scope, "whole-pr");
    assert.equal(row.head_sha, "head2");
    assert.deepEqual(prCoverageGaps(REPO, 1), []);
    assert.equal(full.github.event(), "APPROVE");
    // The repository still reviews only what changed.
    assert.equal(getRepo(REPO)?.review_scope, "incremental");

    // The next push is reviewed incrementally again, from the full review.
    const next = await review(
      "job-4",
      new FakeGithub("head3", [C, D, E], { "head2...head3": [E] }),
    );
    const after = getReviewByJobId("job-4")!;
    assert.equal(after.scope, "incremental");
    assert.match(next.ai.sent(), /markerEcho/);
    assert.doesNotMatch(next.ai.sent(), /markerCharlie/);
  });
});

test("a review that withholds its approval for what is not covered links to the page", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [C]));
    const second = await review(
      "job-2",
      new FakeGithub("head2", [C, D], {
        "head1...head2": new GitHubHttpError(404, "Not Found"),
      }),
    );
    const body = second.github.body();
    assert.ok(body.includes(`(${PAGE})`), body);
    assert.match(
      body,
      /a button that starts one review of the whole pull request/,
    );

    // The round after still does not approve and still links.
    const third = await review(
      "job-3",
      new FakeGithub("head3", [C, D, E], { "head2...head3": [E] }),
    );
    assert.equal(third.github.event(), "COMMENT");
    assert.ok(third.github.body().includes(`(${PAGE})`));
  });
});

test("a review that approves has no link to the page", async () => {
  await withRepo("incremental", async () => {
    const first = await review("job-1", new FakeGithub("head1", [C]));
    assert.equal(first.github.event(), "APPROVE");
    assert.ok(!first.github.body().includes(PAGE));
  });
});

test("with a webhook URL GitHub cannot reach, the review gives no link", async () => {
  await withRepo(
    "incremental",
    async () => {
      await review("job-1", new FakeGithub("head1", [C]));
      const second = await review(
        "job-2",
        new FakeGithub("head2", [C, D], {
          "head1...head2": new GitHubHttpError(404, "Not Found"),
        }),
      );
      assert.doesNotMatch(second.github.body(), /this pull request's page/);
    },
    "http://localhost:5000/github/webhook",
  );
});

test("a manual review without the full flag keeps the incremental scope", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [C]));
    await review(
      "job-2",
      new FakeGithub("head2", [C, D], { "head1...head2": [D] }),
      CLEAN,
      { trigger: "manual" },
    );
    assert.equal(getReviewByJobId("job-2")!.scope, "incremental");
  });
});

test("a push that replaces a queued full review keeps it a full review", async () => {
  await withRepo("incremental", async () => {
    const asked = enqueueManualReview(REPO, 1, { full: true });
    assert.equal(JSON.parse(getJob(asked.id)!.args).full, true);
    const push = enqueue({
      type: "review",
      repo: REPO,
      prNumber: 1,
      args: { trigger: "synchronize" },
    });
    assert.notEqual(push.id, asked.id);
    const args = JSON.parse(getJob(push.id)!.args);
    assert.equal(args.full, true);
    assert.equal(args.trigger, "synchronize");
  });
});

test("a failed full review is retried as a full review", async () => {
  await withRepo("incremental", async () => {
    const asked = enqueueManualReview(REPO, 1, { full: true, model: "m1" });
    setJobStatus(asked.id, "failed", { error: "boom" });
    const failed = getJob(asked.id)!;
    assert.deepEqual(retryTarget(failed, undefined), {
      kind: "review",
      repo: REPO,
      pr: 1,
      model: "m1",
      full: true,
    });
    for (const defaultModel of [false, true]) {
      const { jobIds } = retryRows([`job:${asked.id}`], { defaultModel });
      assert.equal(jobIds.length, 1);
      const args = JSON.parse(getJob(jobIds[0]!)!.args);
      assert.equal(args.full, true, JSON.stringify(args));
      assert.equal(args.model, defaultModel ? undefined : "m1");
    }
  });
});

test("a failed review that was not full is retried as before", async () => {
  await withRepo("incremental", async () => {
    const asked = enqueueManualReview(REPO, 1, { model: "m1" });
    setJobStatus(asked.id, "failed", { error: "boom" });
    const { jobIds } = retryRows([`job:${asked.id}`]);
    const args = JSON.parse(getJob(jobIds[0]!)!.args);
    assert.equal(args.full, undefined);
    assert.equal(args.model, "m1");
  });
});

test("two failed rows of one pull request start one full review when either was full", async () => {
  await withRepo("incremental", async () => {
    insertJob({
      id: "plain",
      type: "review",
      repo: REPO,
      prNumber: 1,
      args: { trigger: "manual" },
    });
    setJobStatus("plain", "failed", { error: "boom" });
    insertJob({
      id: "whole",
      type: "review",
      repo: REPO,
      prNumber: 1,
      args: { trigger: "manual", full: true },
    });
    setJobStatus("whole", "failed", { error: "boom" });
    const { jobIds, skipped } = retryRows(["job:plain", "job:whole"]);
    assert.equal(jobIds.length, 1);
    assert.equal(skipped, 1);
    assert.equal(JSON.parse(getJob(jobIds[0]!)!.args).full, true);
  });
});

test("on a pull request from a fork the page words what is not covered as its review does", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [C]).fromFork());
    const second = await review(
      "job-2",
      new FakeGithub("head2", [C, D], {
        "head1...head2": new GitHubHttpError(404, "Not Found"),
      }).fromFork(),
    );
    // A fork's review is a comment by default, and does not promise an
    // approval after a full review.
    assert.equal(second.github.event(), "COMMENT");
    assert.doesNotMatch(second.github.body(), /is not approved until/);
    const third = await review(
      "job-3",
      new FakeGithub("head3", [C, D, E], { "head2...head3": [E] }).fromFork(),
    );
    const page = prDetail(REPO, 1).coverage;
    assert.match(page, /^These rounds left parts of the pull request unread:/);
    assert.ok(third.github.body().includes(page), third.github.body());
  });
});

test("on a pull request from the repository itself the page says it is not approved", async () => {
  await withRepo("incremental", async () => {
    await withGap();
    const third = await review(
      "job-3",
      new FakeGithub("head3", [C, D, E], { "head2...head3": [E] }),
    );
    const page = prDetail(REPO, 1).coverage;
    assert.match(page, /^This pull request is not approved until/);
    assert.ok(third.github.body().includes(page), third.github.body());
  });
});

const SMART_WHOLE =
  "Smart scope: this round read the whole pull request, because";
const SMART_NEW = "Smart scope: this round read only what changed since head1";

/** A second round of a `smart` repository after a first one that answered
 * `first`, on a push whose comparison answers `compare`. */
async function smartSecondRound(
  first: string,
  compare: Compare,
): Promise<Round> {
  await review("job-1", new FakeGithub("head1", [C, D, E]), first, {
    trigger: "opened",
    ...roundArgs(REPO, undefined),
  });
  return await review(
    "job-2",
    new FakeGithub("head2", [C, D, E2], { "head1...head2": compare }),
    CLEAN,
    { trigger: "synchronize" },
  );
}

const SMALL_PUSH = `${SMART_NEW}, because the pull request has fewer than 20 files and less than half of its changed lines are new.`;

test("smart: the first review reads the whole pull request and says so", async () => {
  await withRepo("smart", async () => {
    const first = await review("job-1", new FakeGithub("head1", [C, D]));
    assert.match(first.ai.sent(), /markerCharlie/);
    assert.match(first.ai.sent(), /markerDelta/);
    assert.equal(getReviewByJobId("job-1")!.scope, "whole-pr");
    assert.ok(
      first.github.body().includes(`${SMART_WHOLE} this is its first review.`),
      first.github.body(),
    );
  });
});

test("smart: a small push with nothing open reads only what changed", async () => {
  await withRepo("smart", async () => {
    const second = await smartSecondRound(CLEAN, [E2]);
    assert.equal(getReviewByJobId("job-2")!.scope, "incremental");
    assert.match(second.ai.sent(), /markerFoxtrot/);
    assert.doesNotMatch(second.ai.sent(), /markerCharlie/);
    assert.ok(second.github.body().includes(SMALL_PUSH), second.github.body());
  });
});

/** A pull request of 20 files whose last one, `src/e.ts`, was read in round
 * 1 and is then changed by `patch`. */
async function largeSecondRound(
  path: string,
  patch: string,
  status = "ahead",
): Promise<Round> {
  const rest = Array.from({ length: 19 }, (_, at) =>
    file(`src/f${at}.ts`, `markerFile${at}()`),
  );
  const before = file(path, "markerEcho()");
  const after = { ...file(path, "markerFoxtrot()"), patch, changes: 2 };
  await review("job-1", new FakeGithub("head1", [...rest, before]), CLEAN, {
    trigger: "opened",
    ...roundArgs(REPO, undefined),
  });
  const github = new FakeGithub("head2", [...rest, after], {
    "head1...head2": [after],
  });
  github.compareStatus = status;
  return await review("job-2", github, CLEAN, { trigger: "synchronize" });
}

test("smart: after a force push a comment change does not show what was taken back", async () => {
  await withRepo("smart", async () => {
    const second = await largeSecondRound(
      "src/e.ts",
      "@@ -1 +1 @@\n-// Retrys once.\n+// Retries once.",
      "diverged",
    );
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.ok(
      second.github.body().includes("its history was rewritten"),
      second.github.body(),
    );
  });
});

test("smart: a push that touches code in a large pull request reads all of it", async () => {
  await withRepo("smart", async () => {
    const second = await largeSecondRound(
      "src/e.ts",
      "@@ -1 +1 @@\n-markerEcho()\n+markerFoxtrot()",
    );
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.match(second.ai.sent(), /markerFile0/);
    assert.ok(
      second.github
        .body()
        .includes(`${SMART_WHOLE} it has 20 files, 20 or more`),
      second.github.body(),
    );
  });
});

test("smart: a typo fixed in a comment or in the docs does not read a large pull request again", async () => {
  for (const [path, patch] of [
    ["src/e.ts", "@@ -1 +1 @@\n-// Retrys once.\n+// Retries once."],
    ["docs/e.md", "@@ -1 +1 @@\n-Retrys once.\n+Retries once."],
  ]) {
    await withRepo("smart", async () => {
      const second = await largeSecondRound(path!, patch!);
      assert.equal(getReviewByJobId("job-2")!.scope, "incremental");
      assert.doesNotMatch(second.ai.sent(), /markerFile0/);
      assert.ok(
        second.github
          .body()
          .includes(
            `${SMART_NEW}, because only text and comments changed since then.`,
          ),
        second.github.body(),
      );
    });
  }
});

test("smart: the round after an open blocking finding reads the whole pull request", async () => {
  await withRepo("smart", async () => {
    const second = await smartSecondRound(BLOCKING, [E2]);
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.match(second.ai.sent(), /markerDelta/);
    assert.ok(
      second.github
        .body()
        .includes(`${SMART_WHOLE} a blocking finding was open`),
      second.github.body(),
    );
  });
});

test("smart: a push that is at least half of the pull request reads all of it", async () => {
  await withRepo("smart", async () => {
    const second = await smartSecondRound(CLEAN, [D, E2]);
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.match(second.ai.sent(), /markerCharlie/);
    assert.ok(
      second.github.body().includes(`${SMART_WHOLE} at least half`),
      second.github.body(),
    );
  });
});

test("smart: changes GitHub cannot give are read with the whole pull request", async () => {
  await withRepo("smart", async () => {
    const second = await smartSecondRound(
      CLEAN,
      new GitHubHttpError(404, "Not Found"),
    );
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.match(second.ai.sent(), /markerCharlie/);
    assert.equal(second.github.event(), "APPROVE");
    assert.deepEqual(prCoverageGaps(REPO, 1), []);
    assert.ok(
      second.github
        .body()
        .includes(`${SMART_WHOLE} the changes since head1 could not be read`),
      second.github.body(),
    );
  });
});

/** Round 1 reads C, D and E, then a push answers `compare` and leaves the
 * pull request with `files`. */
async function smartPush(files: Json[], compare: Compare): Promise<Round> {
  await review("job-1", new FakeGithub("head1", [C, D, E]), CLEAN, {
    trigger: "opened",
    ...roundArgs(REPO, undefined),
  });
  return await review(
    "job-2",
    new FakeGithub("head2", files, { "head1...head2": compare }),
    CLEAN,
    { trigger: "synchronize" },
  );
}

test("smart: a file the push takes out of the pull request counts as a change", async () => {
  const reverted = file("src/e.ts", "markerReverted()");
  const small = { ...file("src/d.ts", "markerSmall()"), changes: 1 };
  // E leaves the pull request: alone, beside a change to D, and by a push
  // whose comparison does not list it at all.
  for (const [files, compare] of [
    [[C, D], [reverted]],
    [
      [C, small],
      [reverted, small],
    ],
    [[C, D], []],
  ] as [Json[], Json[]][]) {
    await withRepo("smart", async () => {
      const second = await smartPush(files, compare);
      assert.doesNotMatch(second.github.body(), /no file of this pull request/);
      assert.doesNotMatch(second.github.body(), /only text and comments/);
    });
  }
});

test("smart: a file a merge of the base branch brought is not the push's change", async () => {
  await withRepo("smart", async () => {
    const second = await smartPush(
      [C, D, E],
      [file("src/base.ts", "markerBase()")],
    );
    assert.ok(
      second.github
        .body()
        .includes(
          `${SMART_NEW}, because no file of this pull request changed since then.`,
        ),
      second.github.body(),
    );
  });
});

test("smart: a push that changed only excluded files says so", async () => {
  await withRepo("smart", async () => {
    await writeTextFile(
      getEnv("CM_CONFIG_PATH")!,
      JSON.stringify({
        coMaintainerMcpAccess: true,
        repos: { [REPO]: { reviewExcludeGlobs: ["src/e.ts"] } },
      }),
    );
    const second = await smartPush([C, D, E2], [E2]);
    assert.ok(
      second.github
        .body()
        .includes(
          `${SMART_NEW}, because only files the repository's exclude setting leaves out changed since then.`,
        ),
      second.github.body(),
    );
  });
});

const SMART_ASKED = `${SMART_WHOLE} a review of the whole pull request was asked for.`;

test("smart: a whole review that was asked for says so", async () => {
  await withRepo("smart", async () => {
    await review("job-1", new FakeGithub("head1", [C, D]));
    const full = await review(
      "job-2",
      new FakeGithub("head1", [C, D]),
      CLEAN,
      FULL,
    );
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.ok(full.github.body().includes(SMART_ASKED), full.github.body());
  });
});

test("smart: an asked whole review run again after a restart still says so", async () => {
  await withRepo("smart", async () => {
    await review("job-1", new FakeGithub("head1", [C, D]));
    // The first run stops after the review row is written.
    const stopped = new FakeGithub("head1", [C, D]);
    stopped.createCheckRun = () => Promise.reject(new Error("restart"));
    stopped.updateCheckRun = () => Promise.reject(new Error("restart"));
    const broken: AiProvider = {
      complete: () => Promise.reject(new Error("restart")),
    };
    insertJob({
      id: "job-2",
      type: "review",
      repo: REPO,
      prNumber: 1,
      args: FULL,
    });
    claimJob("job-2");
    await assert.rejects(
      runReviewJob(getJob("job-2")!, () => {}, stopped, broken),
    );
    const again = new FakeGithub("head1", [C, D]);
    await runReviewJob(
      getJob("job-2")!,
      () => {},
      again,
      new RecordingAi(CLEAN),
    );
    assert.equal(getReviewByJobId("job-2")!.scope, "whole-pr");
    assert.ok(again.body().includes(SMART_ASKED), again.body());
  });
});

test("smart: a review run again after a restart keeps its scope and says why", async () => {
  await withRepo("smart", async () => {
    await review("job-1", new FakeGithub("head1", [C, D, E]), CLEAN, {
      trigger: "opened",
    });
    const github = () =>
      new FakeGithub("head2", [C, D, E2], { "head1...head2": [E2] });
    // The first run stops after the review row is written.
    const stopped = github();
    stopped.createCheckRun = () => Promise.reject(new Error("restart"));
    stopped.updateCheckRun = () => Promise.reject(new Error("restart"));
    const broken: AiProvider = {
      complete: () => Promise.reject(new Error("restart")),
    };
    const args = { trigger: "synchronize" };
    insertJob({ id: "job-2", type: "review", repo: REPO, prNumber: 1, args });
    claimJob("job-2");
    await assert.rejects(
      runReviewJob(getJob("job-2")!, () => {}, stopped, broken),
    );
    const ai = new RecordingAi(CLEAN);
    const again = github();
    await runReviewJob(getJob("job-2")!, () => {}, again, ai);
    assert.equal(getReviewByJobId("job-2")!.scope, "incremental");
    assert.doesNotMatch(ai.sent(), /markerCharlie/);
    assert.ok(again.body().includes(SMALL_PUSH), again.body());
  });
});

test("an incremental or whole-pr repository says nothing about smart scope", async () => {
  for (const scope of ["incremental", "whole-pr"] as const) {
    await withRepo(scope, async () => {
      const first = await review("job-1", new FakeGithub("head1", [C]));
      assert.doesNotMatch(first.github.body(), /Smart scope/);
      const full = await review(
        "job-2",
        new FakeGithub("head1", [C]),
        CLEAN,
        FULL,
      );
      assert.doesNotMatch(full.github.body(), /Smart scope/);
    });
  }
});
