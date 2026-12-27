/** A repository with incremental scope never gets a whole-pr review on its
 * own. What no round covered stays on the pull request's record: while
 * something is there, an incremental round reads only what changed, does not
 * approve, ends its check neutral and names the reason. A whole-pr round that
 * reads everything clears the record. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { claimJob, insertJob } from "../store/jobs.ts";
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

const REPO = "acme/widgets";

async function withRepo(
  scope: "incremental" | "whole-pr",
  fn: () => Promise<void>,
): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/${REPO}`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/${REPO}/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  try {
    await openAppDb();
    activateRepo(REPO, 7);
    updateRepoSettings(REPO, { review_scope: scope });
    markKnowledgeBuilt(REPO, "base1");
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

const A = file("src/a.ts", "markerAlpha()");
const B = file("src/b.ts", "markerBravo()");
const C = file("src/c.ts", "markerCharlie()");
const D = file("src/d.ts", "markerDelta()");

/** A binary file: GitHub sends no patch and counts no lines. */
const BINARY: Json = {
  filename: "assets/logo.png",
  status: "added",
  additions: 0,
  deletions: 0,
  changes: 0,
};

/** What one comparison of two commits answers: its files, or an error. */
type Compare = Json[] | Error;

class FakeGithub implements GitHubClient {
  writes: { endpoint: string; body: Json }[] = [];
  checkUpdates: Json[] = [];
  head: string;
  files: Json[];
  compares: Record<string, Compare>;

  constructor(
    head: string,
    files: Json[],
    compares: Record<string, Compare> = {},
  ) {
    this.head = head;
    this.files = files;
    this.compares = compares;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint === `repos/${REPO}/pulls/1`) {
      return Promise.resolve({
        number: 1,
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: REPO } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    const range = endpoint.split(`repos/${REPO}/compare/`)[1];
    const compare = range ? this.compares[range] : undefined;
    if (compare instanceof Error) return Promise.reject(compare);
    if (compare) return Promise.resolve({ files: compare } as T);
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
/** One finding with no path and no title, which nobody can read, next to a
 * readable one that does not block. */
const UNREADABLE = JSON.stringify({
  findings: [
    { severity: "P1", blocking: true, body: "Something is off." },
    {
      severity: "P3",
      blocking: false,
      path: "src/a.ts",
      lineFrom: 4,
      lineTo: 4,
      title: "Alpha could use a clearer name",
      body: "The name says little.",
    },
  ],
});
const BLOCKING = JSON.stringify({
  findings: [
    {
      severity: "P0",
      blocking: true,
      path: "src/c.ts",
      lineFrom: 4,
      lineTo: 4,
      symbol: "markerCharlie()",
      title: "Charlie drops the retry",
      body: "The retry is gone.",
    },
  ],
});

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
): Promise<Round> {
  const args = { trigger: id === "job-1" ? "opened" : "synchronize" };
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

/** Builds the guide again, with a later stamp than the one before. */
async function rebuildGuide(): Promise<void> {
  await new Promise((done) => setTimeout(done, 20));
  markKnowledgeBuilt(REPO, "base1");
}

function assertIncremental(round: Round): void {
  assert.equal(getReviewByJobId(round.id)!.scope, "incremental");
}

function assertSentOnly(round: Round, sent: string, left: string[]): void {
  assert.ok(round.ai.sent().includes(sent), `${sent} was not sent`);
  for (const marker of left) {
    assert.ok(!round.ai.sent().includes(marker), `${marker} was sent again`);
  }
}

function assertWithheld(round: Round): void {
  assert.equal(round.github.event(), "COMMENT", round.github.body());
  assert.equal(round.github.conclusion(), "neutral");
}

function assertApproved(round: Round): void {
  assert.equal(round.github.event(), "APPROVE", round.github.body());
  assert.equal(round.github.conclusion(), "success");
}

/** Round 1 by its number or by the commit it read. */
const ROUND_ONE = /\bround\s*#?\s*1\b|\bfirst round\b|\bhead1\b/i;

/** One line of the review gives the reason and the round it comes from. */
function assertNamesUnreadable(round: Round): void {
  const body = round.github.body();
  assert.ok(
    body
      .split("\n")
      .some(
        (line) =>
          /could not be read|unreadable/i.test(line) && ROUND_ONE.test(line),
      ),
    body,
  );
}

test("a rebuilt guide leaves later rounds incremental and unapproved until a whole-pr review", async () => {
  await withRepo("incremental", async () => {
    assertApproved(await review("job-1", new FakeGithub("head1", [A, B])));

    await rebuildGuide();
    const second = await review(
      "job-2",
      new FakeGithub("head2", [A, B, C], { "head1...head2": [C] }),
    );
    assertIncremental(second);
    assertSentOnly(second, "markerCharlie", ["markerAlpha", "markerBravo"]);
    assertWithheld(second);
    assert.match(second.github.body(), /guide[^\n]*rebuil|rebuil[^\n]*guide/i);

    const third = await review(
      "job-3",
      new FakeGithub("head3", [A, B, C, D], { "head2...head3": [D] }),
    );
    assertIncremental(third);
    assertSentOnly(third, "markerDelta", ["markerAlpha", "markerBravo"]);
    assertWithheld(third);
    assert.match(third.github.body(), /guide[^\n]*rebuil|rebuil[^\n]*guide/i);
  });
});

test("an unreadable finding keeps the approval back in every later incremental round", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [A]), UNREADABLE);

    const second = await review(
      "job-2",
      new FakeGithub("head2", [A, C], { "head1...head2": [C] }),
    );
    assertIncremental(second);
    assertWithheld(second);
    assertNamesUnreadable(second);

    const third = await review(
      "job-3",
      new FakeGithub("head3", [A, C, D], { "head2...head3": [D] }),
    );
    assertIncremental(third);
    assertWithheld(third);
    assertNamesUnreadable(third);
  });
});

test("a whole-pr round that reads everything clears the record", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [A]), UNREADABLE);
    const second = await review(
      "job-2",
      new FakeGithub("head2", [A, C], { "head1...head2": [C] }),
    );
    assertWithheld(second);

    updateRepoSettings(REPO, { review_scope: "whole-pr" });
    // The finding of round 1 that does not block stays open, so the check of
    // these rounds is not asked about.
    const whole = await review("job-3", new FakeGithub("head3", [A, C]));
    assert.equal(whole.github.event(), "APPROVE", whole.github.body());

    updateRepoSettings(REPO, { review_scope: "incremental" });
    const fourth = await review(
      "job-4",
      new FakeGithub("head4", [A, C, D], { "head3...head4": [D] }),
    );
    assertIncremental(fourth);
    assert.equal(fourth.github.event(), "APPROVE", fourth.github.body());
  });
});

test("a blocking finding still requests changes while something is on the record", async () => {
  await withRepo("incremental", async () => {
    await review("job-1", new FakeGithub("head1", [A]));
    await rebuildGuide();
    const second = await review(
      "job-2",
      new FakeGithub("head2", [A, C], { "head1...head2": [C] }),
      BLOCKING,
    );
    assertIncremental(second);
    assert.equal(second.github.event(), "REQUEST_CHANGES");
  });
});

test("a binary file is never on the record", async () => {
  await withRepo("incremental", async () => {
    assertApproved(await review("job-1", new FakeGithub("head1", [A, BINARY])));
    const second = await review(
      "job-2",
      new FakeGithub("head2", [A, BINARY, C], { "head1...head2": [C] }),
    );
    assertApproved(second);
  });
});

test("on a whole-pr repository a rebuilt guide changes nothing", async () => {
  await withRepo("whole-pr", async () => {
    assertApproved(await review("job-1", new FakeGithub("head1", [A])));
    await rebuildGuide();
    const second = await review("job-2", new FakeGithub("head2", [A, C]));
    assert.equal(getReviewByJobId(second.id)!.scope, "whole-pr");
    assertSentOnly(second, "markerAlpha", []);
    assertApproved(second);
  });
});

/** A line that says the difference between the two commits was not read. */
function saysDifferenceUnread(text: string): boolean {
  return text
    .split("\n")
    .some(
      (line) =>
        /differen|\bdiff\b|compar|chang/i.test(line) &&
        /could not|couldn't|cannot|can't|unable/i.test(line),
    );
}

const cut = Array.from({ length: 300 }, (_, index) =>
  file(`notes/n${index}.txt`, `note${index}`),
);

const UNREADABLE_DIFFERENCES: [string, Compare][] = [
  ["the commit is gone", new GitHubHttpError(404, "Not Found")],
  ["GitHub refuses access", new GitHubHttpError(403, "Forbidden")],
  ["the answer is at the 300 file limit", cut],
];

for (const [name, answer] of UNREADABLE_DIFFERENCES) {
  test(`${name}: no full review runs and nothing is approved`, async () => {
    await withRepo("incremental", async () => {
      assertApproved(await review("job-1", new FakeGithub("head1", [A])));

      const second = await review(
        "job-2",
        new FakeGithub("head2", [A, C], { "head1...head2": answer }),
      );
      assert.ok(!second.ai.sent().includes("markerAlpha"), "a full review ran");
      assert.notEqual(getReviewByJobId(second.id)?.scope, "whole-pr");
      assert.deepEqual(
        second.github.reviews().filter((item) => item.event === "APPROVE"),
        [],
      );
      assert.notEqual(second.github.conclusion(), "success");
      assert.ok(
        saysDifferenceUnread(second.github.said()),
        second.github.said(),
      );

      // What changed up to head2 was never read. The next round either reads
      // it now or does not approve.
      const third = await review(
        "job-3",
        new FakeGithub("head3", [A, C, D], {
          "head1...head3": [C, D],
          "head2...head3": [D],
        }),
      );
      const approved = third.github
        .reviews()
        .some((item) => item.event === "APPROVE");
      assert.ok(
        !approved || third.ai.sent().includes("markerCharlie"),
        "approved without ever reading src/c.ts",
      );
    });
  });
}
