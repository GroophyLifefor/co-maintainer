/** GitHub sends a binary file, an empty file and a permission-only change with
 * no patch and no changed lines. None has a line to read, so it is listed as
 * not read and does not stop the approval. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { writeUserConfig } from "../config.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { insertJob } from "../store/jobs.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import { diffFileFromGithub } from "../pr/diff_plan.ts";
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

/** `dir` also takes the fake provider's `requests.jsonl`. */
async function withEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const names = [
    "CM_APP_DB",
    "CM_REPOS_DIR",
    "CM_CONFIG_PATH",
    "CM_FAKE_AI_DIR",
  ];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  setEnv("CM_FAKE_AI_DIR", dir);
  const offline = offlineEnv(dir);
  await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  try {
    await openAppDb();
    await fn(dir);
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

const CODE = {
  filename: "src/app.ts",
  status: "modified",
  patch: "@@ -4 +4 @@\n-old\n+new",
  additions: 1,
  deletions: 1,
  changes: 2,
};

/** No patch and no changed lines: a binary, empty or permission-only file. */
function noLines(filename: string, status = "added"): Json {
  return { filename, status, additions: 0, deletions: 0, changes: 0 };
}

const CLEAN = '{"findings":[]}';

const BLOCKING = JSON.stringify({
  findings: [
    {
      severity: "P0",
      blocking: true,
      path: "src/app.ts",
      lineFrom: 4,
      lineTo: 4,
      symbol: "helper()",
      title: "The helper deletes every row",
      body: "The helper deletes every row.",
    },
  ],
});

async function run(files: Json[], answer = CLEAN): Promise<FakeGithub> {
  const github = new FakeGithub(files);
  await runReviewJob(seed(), () => {}, github, new FakeAiProvider(answer));
  return github;
}

const NO_TEXT = "No text changes to review.";

/** The rows under `Binary files, not read (N)`. */
function binaryList(body: string, count: number): string[] {
  const lines = body.split("\n");
  const at = lines.indexOf(`Binary files, not read (${count})`);
  assert.notEqual(at, -1, body);
  const rows: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.startsWith("- ")) rows.push(line);
    else if (line.trim() !== "" || rows.length > 0) break;
  }
  return rows;
}

function assertApproved(github: FakeGithub): string {
  const review = github.review();
  assert.equal(review.event, "APPROVE", review.body);
  assert.equal(github.check().conclusion, "success");
  assert.ok(!review.body.includes("Not reviewed ("), review.body);
  return review.body;
}

test("only an added PNG: approved, with no text changes and the file listed", async () => {
  await withEnv(async () => {
    const body = assertApproved(await run([noLines("docs/shot.png")]));
    assert.ok(body.includes(NO_TEXT), body);
    assert.deepEqual(binaryList(body, 1), ["- `docs/shot.png`"]);
  });
});

test("a code file and two PNGs: approved, and the code reaches the model", async () => {
  await withEnv(async (dir) => {
    const body = assertApproved(
      await run([CODE, noLines("a.png"), noLines("b.png", "modified")]),
    );
    assert.deepEqual(binaryList(body, 2), ["- `a.png`", "- `b.png`"]);
    assert.ok(!body.includes(NO_TEXT), body);
    const sent = readFileSync(`${dir}/requests.jsonl`, "utf8");
    assert.ok(sent.includes("src/app.ts"), sent);
    assert.ok(sent.includes("+new"), sent);
  });
});

test("a blocking finding still requests changes next to a PNG", async () => {
  await withEnv(async () => {
    const github = await run([CODE, noLines("a.png")], BLOCKING);
    const review = github.review();
    assert.equal(review.event, "REQUEST_CHANGES", review.body);
    assert.deepEqual(binaryList(review.body, 1), ["- `a.png`"]);
  });
});

test("an empty added file and a permission-only change are listed", async () => {
  await withEnv(async () => {
    const body = assertApproved(
      await run([
        CODE,
        noLines("src/empty.ts"),
        noLines("bin/run.sh", "modified"),
      ]),
    );
    assert.deepEqual(binaryList(body, 2), [
      "- `src/empty.ts`",
      "- `bin/run.sh`",
    ]);
  });
});

test("a pure rename is a rename, not a binary file", async () => {
  await withEnv(async () => {
    const renamed = {
      ...noLines("src/new.ts", "renamed"),
      previous_filename: "src/old.ts",
    };
    assert.equal(diffFileFromGithub(renamed).empty, "renamed");
    const body = assertApproved(await run([renamed]));
    assert.ok(body.includes(NO_TEXT), body);
    assert.ok(!body.includes("Binary files, not read"), body);
  });
});

test("every file excluded: approved, with no text changes", async () => {
  await withEnv(async () => {
    await writeUserConfig({
      repos: { "acme/widgets": { reviewExclude: "^src/" } },
    });
    const body = assertApproved(await run([CODE]));
    assert.ok(body.includes(NO_TEXT), body);
  });
});

test("only a file without changed lines is labeled binary", () => {
  for (const status of ["added", "modified", "removed", "changed"]) {
    assert.equal(diffFileFromGithub(noLines("a", status)).empty, "binary");
  }
  const text = { filename: "a.ts", additions: 1, deletions: 1, changes: 2 };
  assert.equal(diffFileFromGithub(text).empty, "withheld");
});

test("a text file without a patch still stops the approval", async () => {
  await withEnv(async () => {
    const github = await run([
      CODE,
      { filename: "src/styles.ts", additions: 1, deletions: 1, changes: 2 },
      noLines("a.png"),
    ]);
    const review = github.review();
    assert.equal(review.event, "COMMENT", review.body);
    assert.ok(review.body.includes("Not reviewed (1)"), review.body);
    assert.deepEqual(binaryList(review.body, 1), ["- `a.png`"]);
    assert.equal(github.check().conclusion, "neutral");
    assert.equal(github.check().title, "Review incomplete");
  });
});

test("25 binary files: 20 rows and the count of the rest", async () => {
  await withEnv(async () => {
    const files = Array.from({ length: 25 }, (_, i) =>
      noLines(`img/${String(i).padStart(2, "0")}.png`),
    );
    const rows = binaryList(assertApproved(await run(files)), 25);
    assert.equal(rows.length, 21, rows.join("\n"));
    assert.equal(rows[0], "- `img/00.png`");
    assert.equal(rows[19], "- `img/19.png`");
    assert.equal(rows[20], "- and 5 more");
  });
});

test("control characters are removed from a listed file name", async () => {
  await withEnv(async () => {
    const name = `a${String.fromCharCode(7)}b.png`;
    const body = assertApproved(await run([noLines(name)]));
    assert.deepEqual(binaryList(body, 1), ["- `ab.png`"]);
  });
});

test("the review docs say these files do not stop the approval", () => {
  const page = readFileSync(
    new URL("../../docs/docs/review.md", import.meta.url),
    "utf8",
  );
  const sentences = page.replace(/\s+/g, " ").split(/(?<=\.)\s+/);
  const stale = sentences.filter(
    (sentence) =>
      /binary file/i.test(sentence) && /\bis not approved\b/i.test(sentence),
  );
  assert.deepEqual(stale, []);
  assert.ok(
    sentences.some(
      (sentence) =>
        /binary/i.test(sentence) &&
        /\bempty\b/i.test(sentence) &&
        /permission/i.test(sentence) &&
        /(do not|does not|don't|doesn't) (stop|block|prevent)[^.]*approv/i.test(
          sentence,
        ),
    ),
    "no sentence says binary, empty and permission-only files do not stop the approval",
  );
});
