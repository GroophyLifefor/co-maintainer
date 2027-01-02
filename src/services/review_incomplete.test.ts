/** A review whose model never saw some files (dropped by the diff budget, or
 * sent by GitHub without a patch) does not approve the pull request, and its
 * check run does not report success. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { writeUserConfig } from "../config.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { claimJob, insertJob } from "../store/jobs.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import {
  listFindingsForReview,
  setFindingDismissed,
} from "../store/findings.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import {
  approveAfterWithdrawal,
  reconcileReview,
  runReviewJob,
} from "./review.ts";
import type { GitHubClient, Json } from "../types.ts";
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

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  try {
    await openAppDb();
    await fn();
    assert.deepEqual(offline.fetched, [], "the test used the network");
  } finally {
    await closeAppDb();
    offline.restore();
    await removePath(dir, { recursive: true });
    names.forEach((name, index) => {
      const value = originals[index];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    });
  }
}

class FakeGithub implements GitHubClient {
  writes: { endpoint: string; body: Json }[] = [];
  checkUpdates: Json[] = [];
  listedReviews: Json[] = [];
  files: Json[];
  head = "head1";

  constructor(files: Json[]) {
    this.files = files;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.includes("/pulls/1") && !endpoint.includes("/files")) {
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: "acme/widgets" } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    throw new Error(`unexpected request ${endpoint}`);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint.includes("/files")) {
      return Promise.resolve(this.files as T[]);
    }
    if (endpoint.includes("/reviews")) {
      return Promise.resolve(this.listedReviews as T[]);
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

  /** The one review this run posted. */
  review(): { event: string; body: string } {
    const posted = this.writes.filter((write) =>
      write.endpoint.endsWith("/pulls/1/reviews"),
    );
    assert.equal(posted.length, 1, JSON.stringify(this.writes));
    return posted[0]!.body as { event: string; body: string };
  }

  /** How the check run ended. */
  check(): { conclusion: string; title: string; summary: string } {
    const done = this.checkUpdates.filter(
      (item) => item.status === "completed",
    );
    const last = done.at(-1);
    assert.ok(last, "the check run was never completed");
    const output = last.output as Json;
    return {
      conclusion: String(last.conclusion),
      title: String(output.title),
      summary: String(output.summary),
    };
  }
}

function seed(): JobRow {
  activateRepo("acme/widgets", 7);
  markKnowledgeBuilt("acme/widgets", "head1");
  insertJob({
    id: "job-rev",
    type: "review",
    repo: "acme/widgets",
    prNumber: 1,
    args: { trigger: "opened" },
  });
  return jobRow("job-rev");
}

function jobRow(id: string): JobRow {
  return {
    id,
    type: "review",
    repo: "acme/widgets",
    pr_number: 1,
    status: "running",
    args: JSON.stringify({ trigger: "opened" }),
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
}

const SENT = {
  filename: "src/app.ts",
  patch: "@@ -4 +4 @@\n-old\n+new",
  additions: 1,
  deletions: 1,
  changes: 2,
};

/** GitHub sends no patch for this one. */
const WITHHELD = {
  filename: "src/huge.ts",
  additions: 9000,
  deletions: 0,
  changes: 9000,
};

/** Small files that together are over the diff budget. */
function overBudget(): Json[] {
  const line = `+${"x".repeat(60)}`;
  return Array.from({ length: 500 }, (_, i) => ({
    filename: `src/f${String(i).padStart(3, "0")}.ts`,
    patch: `@@ -0,0 +1,8 @@\n${Array(8).fill(line).join("\n")}`,
    additions: 8,
    changes: 8,
  }));
}

const CLEAN = '{"findings":[]}';

function blocking(path: string, at: number): string {
  return JSON.stringify({
    findings: [
      {
        severity: "P0",
        blocking: true,
        path,
        lineFrom: at,
        lineTo: at,
        symbol: "helper()",
        title: "The helper deletes every row",
        body: "The helper deletes every row.",
      },
    ],
  });
}

async function run(files: Json[], answer: string): Promise<FakeGithub> {
  const github = new FakeGithub(files);
  await runReviewJob(seed(), () => {}, github, new FakeAiProvider(answer));
  return github;
}

function assertIncompleteCheck(github: FakeGithub, missing?: number): void {
  const check = github.check();
  assert.equal(check.conclusion, "neutral", JSON.stringify(check));
  assert.equal(check.title, "Review incomplete");
  const count =
    missing === undefined
      ? /\b\d+ files?\b/
      : new RegExp(`\\b${missing} files?\\b`);
  assert.match(check.summary, count);
}

/** One sentence that says there is no approval because files were not
 * reviewed. */
function saysWhyNotApproved(body: string): boolean {
  return body
    .split(/\n|(?<=\.)\s+/)
    .some(
      (sentence) =>
        /(\bnot|n't)\s+(been\s+)?approv|\bno approval/i.test(sentence) &&
        /(\bnot|n't|\bnever)\s+(been\s+)?review|\bunreviewed/i.test(sentence),
    );
}

test("a file without a patch and no findings: a comment, not an approval", async () => {
  await withEnv(async () => {
    const github = await run([SENT, WITHHELD], CLEAN);
    const review = github.review();
    assert.equal(review.event, "COMMENT", review.body);
    assert.ok(review.body.includes("Not reviewed (1)"), review.body);
    assert.ok(saysWhyNotApproved(review.body), review.body);
    assertIncompleteCheck(github, 1);
  });
});

test("a blocking finding still requests changes when a file is missing", async () => {
  await withEnv(async () => {
    const github = await run([SENT, WITHHELD], blocking("src/app.ts", 4));
    assert.equal(github.review().event, "REQUEST_CHANGES");
    assertIncompleteCheck(github, 1);
  });
});

test("files dropped by the diff budget: a comment and a neutral check", async () => {
  await withEnv(async () => {
    const github = await run(overBudget(), CLEAN);
    const review = github.review();
    const dropped = Number(/Not reviewed \((\d+)\)/.exec(review.body)?.[1]);
    assert.ok(dropped > 0, review.body);
    assert.equal(review.event, "COMMENT", review.body);
    assert.ok(saysWhyNotApproved(review.body), review.body);
    assertIncompleteCheck(github, dropped);
  });
});

test("every file sent in full and no findings still approves", async () => {
  await withEnv(async () => {
    const github = await run([SENT], CLEAN);
    const review = github.review();
    assert.equal(review.event, "APPROVE", review.body);
    assert.ok(!saysWhyNotApproved(review.body), review.body);
    assert.equal(github.check().conclusion, "success");
  });
});

test("a partial or summarized file alone does not stop the approval", async () => {
  await withEnv(async () => {
    const patch = `@@ -0,0 +1,400 @@\n${Array(400)
      .fill(`+${"y".repeat(60)}`)
      .join("\n")}`;
    const github = await run(
      [{ filename: "src/big.ts", patch, additions: 400, changes: 400 }],
      CLEAN,
    );
    const review = github.review();
    assert.match(review.body, /Coverage: 0 full/);
    assert.ok(!review.body.includes("Not reviewed ("), review.body);
    assert.equal(review.event, "APPROVE", review.body);
    assert.equal(github.check().conclusion, "success");
  });
});

test("comment mode posts a comment as before", async () => {
  await withEnv(async () => {
    await writeUserConfig({ reviewEvent: "comment" });
    const github = await run([SENT, WITHHELD], CLEAN);
    assert.equal(github.review().event, "COMMENT");
  });
});

test("a review finished after a restart does not report success with a missing file", async () => {
  await withEnv(async () => {
    const job = seed();
    const first = new FakeGithub([SENT, WITHHELD]);
    // The server dies right after GitHub took the review.
    first.write = <T>(endpoint: string, body: unknown): Promise<T> => {
      first.writes.push({ endpoint, body: body as Json });
      return Promise.reject(new Error("process died"));
    };
    await assert.rejects(
      runReviewJob(job, () => {}, first, new FakeAiProvider(CLEAN)),
    );
    const { getAppDb } = await import("../store/app_db.ts");
    getAppDb()
      .prepare(`UPDATE reviews SET status = 'posting' WHERE job_id = ?`)
      .run(job.id);

    const github = new FakeGithub([SENT, WITHHELD]);
    github.listedReviews = [
      {
        id: 1001,
        commit_id: "head1",
        user: { type: "Bot", login: "app[bot]" },
        body: first.review().body,
      },
    ];
    await reconcileReview(job, () => {}, github);
    assertIncompleteCheck(github, 1);
  });
});

test("a review finished after a restart does not report success when the approval was held", async () => {
  await withEnv(async () => {
    const job = seed();
    const first = new FakeGithub([SENT]);
    // A newer commit is there by the time of the post, and the server dies
    // right after GitHub took the review.
    const read = first.request.bind(first);
    let reads = 0;
    first.request = async <T>(endpoint: string): Promise<T> => {
      const pull = await read<{ head: { sha: string } }>(endpoint);
      if (endpoint.endsWith("/pulls/1") && ++reads > 1) pull.head.sha = "head2";
      return pull as T;
    };
    first.write = <T>(endpoint: string, body: unknown): Promise<T> => {
      first.writes.push({ endpoint, body: body as Json });
      return Promise.reject(new Error("process died"));
    };
    await assert.rejects(
      runReviewJob(job, () => {}, first, new FakeAiProvider(CLEAN)),
    );
    assert.equal(first.review().event, "COMMENT");
    const { getAppDb } = await import("../store/app_db.ts");
    getAppDb()
      .prepare(`UPDATE reviews SET status = 'posting' WHERE job_id = ?`)
      .run(job.id);

    const github = new FakeGithub([SENT]);
    github.listedReviews = [
      {
        id: 1001,
        commit_id: "head1",
        user: { type: "Bot", login: "app[bot]" },
        body: first.review().body,
      },
    ];
    await reconcileReview(job, () => {}, github);
    assert.equal(github.check().conclusion, "neutral");
  });
});

/** Reviews with a blocking finding, closes it, and asks for the late
 * approval. */
async function withdraw(
  files: Json[],
  path: string,
  at: number,
  headNow?: string,
) {
  const github = await run(files, blocking(path, at));
  assert.equal(github.review().event, "REQUEST_CHANGES");
  const review = getReviewByJobId("job-rev")!;
  const [finding] = listFindingsForReview(review.id);
  assert.equal(setFindingDismissed(finding!.id, true), 1);
  github.listedReviews = [
    {
      id: Number(review.posted_review_id),
      state: "CHANGES_REQUESTED",
      user: { type: "Bot", login: "app[bot]" },
    },
  ];
  if (headNow) github.head = headNow;
  const writes = github.writes.length;
  const checks = github.checkUpdates.length;
  const result = await approveAfterWithdrawal(
    github,
    "acme/widgets",
    1,
    path,
    () => {},
  );
  return {
    result,
    posted: github.writes.slice(writes),
    checks: github.checkUpdates.slice(checks),
  };
}

for (const [name, files, path, at] of [
  ["a withheld file", () => [SENT, WITHHELD], "src/app.ts", 4],
  ["dropped files", overBudget, "src/f000.ts", 1],
] as const) {
  test(`no late approval for a review that had ${name}`, async () => {
    await withEnv(async () => {
      const late = await withdraw(files(), path, at);
      assert.equal(late.result, "skipped");
      assert.deepEqual(late.posted, []);
      assert.deepEqual(late.checks, []);
    });
  });
}

test("a fully covered review is still approved after the withdrawal", async () => {
  await withEnv(async () => {
    const late = await withdraw([SENT], "src/app.ts", 4);
    assert.equal(late.result, "approved");
    assert.equal(late.posted.length, 1);
    assert.equal(late.posted[0]!.body.event, "APPROVE");
  });
});

test("no late approval when the head moved after the review", async () => {
  await withEnv(async () => {
    const late = await withdraw([SENT], "src/app.ts", 4, "head2");
    assert.equal(late.result, "skipped");
    assert.deepEqual(late.posted, []);
    assert.deepEqual(late.checks, []);
  });
});

test("no late approval while a finding rewritten as non-blocking is open", async () => {
  await withEnv(async () => {
    const two = JSON.parse(blocking("src/app.ts", 4)) as { findings: Json[] };
    two.findings.push({
      ...two.findings[0],
      severity: "P1",
      lineFrom: 20,
      lineTo: 20,
      symbol: "other()",
    });
    const patch = "@@ -4 +4 @@\n-a\n+b\n@@ -20 +20 @@\n-c\n+d";
    const files = [{ ...SENT, patch }];
    const first = await run(files, JSON.stringify(two));
    assert.equal(first.review().event, "REQUEST_CHANGES");

    // The next round keeps both open and calls the second one non-blocking.
    claimJob("job-rev");
    insertJob({
      id: "job-rev-2",
      type: "review",
      repo: "acme/widgets",
      prNumber: 1,
      args: { trigger: "synchronize" },
    });
    const second = new FakeGithub(files);
    second.head = "head2";
    const rewritten = { ...two.findings[1], severity: "P3", blocking: false };
    await runReviewJob(
      jobRow("job-rev-2"),
      () => {},
      second,
      new FakeAiProvider(JSON.stringify({ findings: [rewritten] })),
    );
    assert.equal(second.review().event, "REQUEST_CHANGES");

    const review = getReviewByJobId("job-rev-2")!;
    const kept = listFindingsForReview(review.id).find(
      (row) => row.line_from === 4,
    );
    assert.equal(setFindingDismissed(kept!.id, true), 1);
    second.listedReviews = [
      {
        id: Number(review.posted_review_id),
        state: "CHANGES_REQUESTED",
        user: { type: "Bot", login: "app[bot]" },
      },
    ];
    const writes = second.writes.length;
    const result = await approveAfterWithdrawal(
      second,
      "acme/widgets",
      1,
      "src/app.ts",
      () => {},
    );
    assert.equal(result, "skipped");
    assert.equal(second.writes.length, writes);
  });
});

/** The `##` or `###` sections of the review docs that match `marker`. */
function docsSection(marker: RegExp): string {
  const page = readFileSync(
    new URL("../../docs/docs/review.md", import.meta.url),
    "utf8",
  );
  const found = page.split(/^(?=##)/m).filter((part) => marker.test(part));
  assert.ok(found.length > 0, `no section matches ${marker}`);
  return found.join("\n");
}

/** A paragraph or list item that says incomplete coverage means no approval. */
function statesNoApproval(section: string): boolean {
  return section
    .split(/\n\s*\n|\n(?=- )/)
    .map((block) => block.replace(/\s+/g, " "))
    .some(
      (block) =>
        /dropped|withheld|not reviewed|incomplete/i.test(block) &&
        /(\bnot|n't|\bnever)\s+(\w+\s+)?approv|\bno approval/i.test(block),
    );
}

test("the docs say it where they explain the coverage list", () => {
  const section = docsSection(/diff_withheld/);
  assert.ok(statesNoApproval(section), section);
});

test("the docs say it where they explain what a bot approval counts for", () => {
  const section = docsSection(/bot approval counts/i);
  assert.ok(statesNoApproval(section), section);
});
