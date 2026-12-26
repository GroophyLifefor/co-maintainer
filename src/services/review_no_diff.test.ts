/** A text file GitHub sends no patch for still stops the approval. The posted
 * review shows its line counts and links to the docs section that says how to
 * leave a generated file out, and an excluded file never stops the approval. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { writeUserConfig } from "../config.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { insertJob } from "../store/jobs.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import { runReviewJob } from "./review.ts";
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
  files: Json[];

  constructor(files: Json[]) {
    this.files = files;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.includes("/pulls/1") && !endpoint.includes("/files")) {
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha: "head1", repo: { full_name: "acme/widgets" } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    throw new Error(`unexpected request ${endpoint}`);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint.includes("/files")) {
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

  /** The one review this run posted. */
  review(): { event: string; body: string } {
    const posted = this.writes.filter((write) =>
      write.endpoint.endsWith("/pulls/1/reviews"),
    );
    assert.equal(posted.length, 1, JSON.stringify(this.writes));
    return posted[0]!.body as { event: string; body: string };
  }

  /** How the check run ended. */
  check(): { conclusion: string; title: string } {
    const last = this.checkUpdates
      .filter((item) => item.status === "completed")
      .at(-1);
    assert.ok(last, "the check run was never completed");
    return {
      conclusion: String(last.conclusion),
      title: String((last.output as Json).title),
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
  return {
    id: "job-rev",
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

async function run(files: Json[]): Promise<FakeGithub> {
  const github = new FakeGithub(files);
  await runReviewJob(
    seed(),
    () => {},
    github,
    new FakeAiProvider('{"findings":[]}'),
  );
  return github;
}

const SENT = {
  filename: "src/app.ts",
  status: "modified",
  patch: "@@ -4 +4 @@\n-old\n+new",
  additions: 1,
  deletions: 1,
  changes: 2,
};

/** A text file GitHub sends no patch for. */
function withheld(filename: string, additions = 1, deletions = 1): Json {
  return {
    filename,
    status: "modified",
    additions,
    deletions,
    changes: additions + deletions,
  };
}

/** Small files that together are over the diff budget. */
function overBudget(): Json[] {
  const line = `+${"x".repeat(60)}`;
  return Array.from({ length: 500 }, (_, i) => ({
    filename: `src/f${String(i).padStart(3, "0")}.ts`,
    status: "added",
    patch: `@@ -0,0 +1,8 @@\n${Array(8).fill(line).join("\n")}`,
    additions: 8,
    deletions: 0,
    changes: 8,
  }));
}

const ANCHOR = "files-without-a-diff";
const LINK = `https://docs.co-maintainer.com/docs/review#${ANCHOR}`;
const SENTENCE =
  "GitHub sent no diff for these files. If a file is generated, you can leave it out of review:";

/** The `Not reviewed (N)` rows, and the body text after the last of them. */
function notReviewed(body: string): { rows: string[]; after: string } {
  const lines = body.split("\n");
  const at = lines.findIndex((line) => /^Not reviewed \(\d+\)$/.test(line));
  assert.notEqual(at, -1, body);
  let end = at + 1;
  while (lines[end]?.startsWith("- ")) end += 1;
  return {
    rows: lines.slice(at + 1, end),
    after: lines.slice(end).join("\n"),
  };
}

/** The exclude line is there once, with its link, on one line under the list
 * and above the Metadata block. */
function assertExcludeLine(body: string): void {
  assert.equal(body.split(SENTENCE).length - 1, 1, body);
  const under = notReviewed(body).after.split("<details>")[0]!;
  const line = under.split("\n").find((text) => text.includes(SENTENCE));
  assert.ok(line, body);
  assert.ok(line.includes(`[Files without a diff](${LINK})`), body);
}

function assertNoExcludeLine(body: string): void {
  assert.ok(!body.includes(SENTENCE), body);
  assert.ok(!body.includes(ANCHOR), body);
}

function assertIncomplete(github: FakeGithub): string {
  const review = github.review();
  assert.equal(review.event, "COMMENT", review.body);
  assert.deepEqual(github.check(), {
    conclusion: "neutral",
    title: "Review incomplete",
  });
  return review.body;
}

test("one file without a patch: its counts and the exclude line", async () => {
  await withEnv(async () => {
    const body = assertIncomplete(await run([withheld("src/styles.ts")]));
    const { rows } = notReviewed(body);
    assert.equal(rows.length, 1, body);
    assert.match(rows[0]!, /^- `?src\/styles\.ts`? \(\+1 -1\)/);
    assertExcludeLine(body);
  });
});

test("several files without a patch: counts on each row, one line", async () => {
  await withEnv(async () => {
    const body = assertIncomplete(
      await run([
        SENT,
        withheld("src/a.ts", 12, 3),
        withheld("src/b.ts", 9000, 0),
      ]),
    );
    const { rows } = notReviewed(body);
    assert.equal(rows.length, 2, body);
    assert.match(rows[0]!, /^- `?src\/a\.ts`? \(\+12 -3\)/);
    assert.match(rows[1]!, /^- `?src\/b\.ts`? \(\+9000 -0\)/);
    assertExcludeLine(body);
  });
});

for (const [name, setting] of [
  ["an exclude glob", { reviewExcludeGlobs: ["dist/**"] as string[] }],
  ["the exclude pattern", { reviewExclude: "^dist/" }],
] as [string, { reviewExcludeGlobs?: string[]; reviewExclude?: string }][]) {
  test(`a file without a patch matched by ${name} is left out`, async () => {
    // Without the setting the same file stops the approval and gets the line.
    await withEnv(async () => {
      const body = assertIncomplete(
        await run([SENT, withheld("dist/app.css")]),
      );
      assertExcludeLine(body);
    });
    await withEnv(async () => {
      await writeUserConfig({
        repos: { "acme/widgets": { ...setting } },
      });
      const github = await run([SENT, withheld("dist/app.css")]);
      const { event, body } = github.review();
      assert.equal(event, "APPROVE", body);
      assert.equal(github.check().conclusion, "success");
      assert.ok(!body.includes("Not reviewed ("), body);
      assert.ok(!body.includes("dist/app.css"), body);
      assertNoExcludeLine(body);
      const start = body.indexOf("<summary>Metadata</summary>");
      assert.notEqual(start, -1, body);
      assert.match(body.slice(start), /- Excluded: 1 file matching /);
      assert.doesNotMatch(body.slice(0, start), /excluded/i);
    });
  });
}

test("the line is shown for a withheld file, not for dropped files alone", async () => {
  await withEnv(async () => {
    const body = assertIncomplete(await run(overBudget()));
    assert.ok(notReviewed(body).rows.length > 0, body);
    assertNoExcludeLine(body);
  });
  // With dropped files too, the withheld row falls past the 20 shown rows.
  await withEnv(async () => {
    const body = assertIncomplete(
      await run([...overBudget(), withheld("src/styles.ts")]),
    );
    assert.match(notReviewed(body).rows.at(-1)!, /^- and \d+ more$/);
    assertExcludeLine(body);
  });
});

function docs(path: string): string {
  return readFileSync(new URL(`../../docs/${path}`, import.meta.url), "utf8");
}

/** The text under the `Files without a diff` heading, on one line. */
function docsSection(): string {
  const parts = docs("md/review.md").split(/^(?=##)/m);
  const found = parts.filter((part) =>
    /^###? Files without a diff\s*\n/.test(part),
  );
  assert.equal(found.length, 1, "no one heading `Files without a diff`");
  return found[0]!.replace(/\s+/g, " ");
}

test("the review docs say how to leave a generated file out", () => {
  const section = docsSection();
  assert.ok(
    section.includes(
      "co-maintainer set --repo owner/repo --review-exclude-glob=dist/**",
    ),
    section,
  );
  assert.match(section, /no diff/i);
  assert.match(section, /approv/i);
  assert.match(section, /Excluded files/);
  assert.match(section, /repository settings/i);
  assert.match(section, /(never|not) (be |been )?reviewed/i);
  assert.match(section, /only[^.]*generated/i);
  assert.match(section, /(never|not)[^.]*source code/i);
  assert.match(
    section,
    /binary files?[^.]*(do not|does not|don't|doesn't|never) (stop|block|prevent)[^.]*approv/i,
  );
});

test("the link in the review ends with the id of the docs heading", async () => {
  docsSection();
  const id = new RegExp(`<h[23][^>]*\\sid="${ANCHOR}"`);
  assert.match(docs("docs/review.html"), id);
  await withEnv(async () => {
    const body = assertIncomplete(await run([withheld("src/styles.ts")]));
    const link =
      /https:\/\/docs\.co-maintainer\.com\/docs\/review#([\w-]+)/.exec(body);
    assert.ok(link, body);
    assert.equal(link[1], ANCHOR);
  });
});
