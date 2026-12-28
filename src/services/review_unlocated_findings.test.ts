/** A finding of a usable JSON answer is never silently dropped. One with a
 * path and a title but no positive line is a file-level finding. One without a
 * path or a title, or that is not an object, is unreadable: the review says so
 * and does not approve. Checked on the pull request review, the push review and
 * the remote review. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { reposDir, writeUserConfig } from "../config.ts";
import { FakeAiProvider } from "../ai/fake.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getJob, insertJob, setJobStatus } from "../store/jobs.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { listFindingsForReview } from "../store/findings.ts";
import { getRemoteSyncResult } from "../remote/server/sessions.ts";
import { getPushResult } from "../store/watch.ts";
import { createApp } from "../server/app.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  readTextFile,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import type { AiRequest, AiResponse, GitHubClient, Json } from "../types.ts";
import type { JobRow } from "../store/rows.ts";
import { claimAndRun } from "./jobs.ts";
import { runReviewJob } from "./review.ts";
import { queuePush, registerPushReviewHandlers } from "./push_review.ts";
import { registerRemoteReviewHandler } from "./remote_review.ts";
import { createRemoteToken } from "./remote_tokens.ts";

const REPO = "acme/widgets";
const REMOTE_REPO = "Owner/Repo";
const FILE = "src/app.ts";
const OTHER = "src/settings.ts";
const BEFORE = "1".repeat(40);
const AFTER = "2".repeat(40);
const NOTE = "This file must not be committed";

// punctuation: code, a fixture line of source code in the reviewed patch
const source = (n: number) => `export const value${n} = ${n};`;
const lines = Array.from({ length: 40 }, (_, i) => source(i + 1));
const patchOf = (all: string[]) =>
  `@@ -0,0 +1,${all.length} @@\n${all.map((line) => `+${line}`).join("\n")}`;
const PATCH = patchOf(lines);

/** A finding on a line of FILE. */
function lined(severity: string, line: number): Record<string, unknown> {
  return {
    severity,
    blocking: severity === "P0" || severity === "P1",
    path: FILE,
    lineFrom: line,
    lineTo: line,
    title: `Line ${line} is wrong`,
    body: `Line ${line} returns the wrong value.`,
  };
}

/** A finding about OTHER as a whole. `lineFrom` is left out when not given. */
function fileLevel(
  severity: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    severity,
    blocking: severity === "P0" || severity === "P1",
    path: OTHER,
    title: "The settings file is committed",
    body: NOTE,
    ...extra,
  };
}

const answer = (
  findings: unknown[],
  previousFindings?: Record<string, unknown>[],
) =>
  JSON.stringify({
    findings,
    ...(previousFindings ? { previousFindings } : {}),
  });

const stored = (reviewId: string) =>
  listFindingsForReview(reviewId).map((row) => ({
    path: row.path,
    from: row.line_from,
    severity: row.severity,
    state: row.state,
    title: row.title,
    body: row.body_md,
  }));

type Stored = ReturnType<typeof stored>[number];

/** The row of the finding about OTHER: kept, with no line. */
function assertFileLevel(
  rows: Stored[],
  severity: string,
  impact: "blocking" | "non-blocking",
): Stored {
  const found = rows.filter((row) => row.path === OTHER);
  assert.equal(found.length, 1, `file-level finding: ${JSON.stringify(rows)}`);
  const row = found[0]!;
  assert.equal(row.severity, severity);
  assert.ok(!(Number(row.from) > 0), `it has no line, got ${row.from}`);
  assert.ok(row.title.includes(`${severity} · ${impact}`), row.title);
  assert.ok(row.body.includes(NOTE), row.body);
  return row;
}

const couldNotRead = (count: number) =>
  new RegExp(
    `\\b${count} finding(?:s|\\(s\\))?\\b[^\\n"]*could not be read`,
    "i",
  );

async function guide(repo: string): Promise<void> {
  await mkdirPath(`${reposDir()}/${repo}`, { recursive: true });
  await writeTextFile(
    `${reposDir()}/${repo}/PR_REVIEW_GUIDE.md`,
    "# Guide\nKeep helpers honest.\n",
  );
}

/** Temporary config, database and guides, and no network: neither git nor
 * `fetch` unless `fetcher` is given. */
async function isolated(
  repo: string,
  fn: () => Promise<void>,
  fetcher?: typeof fetch,
): Promise<void> {
  const names = [
    "CM_FAKE_AI",
    "CM_FAKE_REVIEW_FILE",
    "CM_FAKE_AI_DIR",
    "CM_OPENROUTER_URL",
  ];
  const saved = new Map(names.map((name) => [name, getEnv(name)]));
  try {
    await withIsolatedHome(async () => {
      const offline = offlineEnv(tempDirSync());
      if (fetcher) globalThis.fetch = fetcher;
      try {
        for (const name of names) deleteEnv(name);
        await openAppDb();
        await guide(repo);
        await fn();
      } finally {
        await closeAppDb();
        offline.restore();
      }
    });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
  }
}

/** Every AI call of a queued job answers with `text`. */
async function fakeAnswer(text: string): Promise<void> {
  const path = `${tempDirSync()}/answer.json`;
  await writeTextFile(path, text);
  setEnv("CM_FAKE_AI", "1");
  setEnv("CM_FAKE_REVIEW_FILE", path);
}

// --- pull request review -----------------------------------------------------

class FakeGithub implements GitHubClient {
  reviews: { event: string; body: string; comments: Json[] }[] = [];
  conclusions: string[] = [];

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.includes("/compare/")) {
      return Promise.resolve({ files: this.files() } as T);
    }
    if (endpoint.includes("/pulls/1") && !endpoint.includes("/files")) {
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha: "head1", repo: { full_name: REPO } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    return Promise.resolve({ permission: "read", role_name: "read" } as T);
  }

  files(): Json[] {
    return [
      { filename: FILE, patch: PATCH },
      { filename: OTHER, patch: PATCH },
    ];
  }

  pages<T>(endpoint: string): Promise<T[]> {
    return Promise.resolve(
      (endpoint.includes("/files") ? this.files() : []) as T[],
    );
  }

  write<T>(endpoint: string, body: unknown): Promise<T> {
    if (endpoint.includes("/reviews")) {
      this.reviews.push(body as FakeGithub["reviews"][number]);
    }
    return Promise.resolve({ id: 1000 } as T);
  }

  createCheckRun<T>(): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(_endpoint?: string, body?: unknown): Promise<T> {
    const conclusion = (body as { conclusion?: string })?.conclusion;
    if (conclusion) this.conclusions.push(conclusion);
    return Promise.resolve({ id: 9001 } as T);
  }
}

/** Runs one review round of pull request 1 and returns what it left. */
async function prRound(id: string, ai: FakeAiProvider) {
  if (id === "job-1") {
    activateRepo(REPO, 7);
    markKnowledgeBuilt(REPO, "head1");
  }
  const args = { trigger: id === "job-1" ? "opened" : "manual" };
  insertJob({ id, type: "review", repo: REPO, prNumber: 1, args });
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
  const github = new FakeGithub();
  const logs: { level: string; message: string }[] = [];
  await runReviewJob(
    job,
    (level, message) => logs.push({ level, message }),
    github,
    ai,
  );
  setJobStatus(id, "done");
  assert.equal(github.reviews.length, 1, "one review posted");
  return {
    review: github.reviews[0]!,
    rows: stored(getReviewByJobId(id)!.id),
    conclusion: github.conclusions.at(-1),
    logs,
  };
}

async function firstRound(findings: unknown[]) {
  return await prRound("job-1", new FakeAiProvider(answer(findings)));
}

type Round = Awaited<ReturnType<typeof prRound>>;

function assertShown(round: Round): void {
  assert.ok(round.review.body.includes(OTHER), round.review.body);
  assert.ok(round.review.body.includes(NOTE), round.review.body);
  assert.deepEqual(
    round.review.comments.filter((comment) => comment.path === OTHER),
    [],
    "a file-level finding has no inline comment",
  );
}

for (const [name, extra] of [
  ["lineFrom 0", { lineFrom: 0, lineTo: 0 }],
  ["no lineFrom", {}],
  ["a negative lineFrom", { lineFrom: -3 }],
] as const) {
  test(`PR review: a blocking finding with ${name} is kept and blocks`, async () => {
    await isolated(REPO, async () => {
      const round = await firstRound([fileLevel("P0", extra), lined("P2", 20)]);
      assert.equal(round.rows.length, 2, JSON.stringify(round.rows));
      assertFileLevel(round.rows, "P0", "blocking");
      assertShown(round);
      assert.equal(round.review.event, "REQUEST_CHANGES", round.review.body);
    });
  });
}

test("PR review: a lone non-blocking finding with no line is shown and approves", async () => {
  await isolated(REPO, async () => {
    const round = await firstRound([fileLevel("P2")]);
    assert.equal(round.rows.length, 1, JSON.stringify(round.rows));
    assertFileLevel(round.rows, "P2", "non-blocking");
    assertShown(round);
    assert.equal(round.review.event, "APPROVE", round.review.body);
    assert.doesNotMatch(round.review.body, /could not be read/i);
  });
});

for (const [name, extra] of [
  ["an empty title", { title: "" }],
  ["an empty path", { path: "" }],
] as const) {
  test(`PR review: a finding with ${name} stops the approval`, async () => {
    await isolated(REPO, async () => {
      const round = await firstRound([
        { ...lined("P1", 30), ...extra },
        lined("P3", 20),
      ]);
      assert.equal(round.rows.length, 1, JSON.stringify(round.rows));
      assert.equal(round.review.event, "COMMENT", round.review.body);
      assert.equal(round.conclusion, "neutral");
      assert.match(round.review.body, couldNotRead(1));
      assert.ok(
        round.logs.some(
          (line) =>
            line.level === "warn" &&
            /\b1\b/.test(line.message) &&
            /could not be read|unreadable/i.test(line.message),
        ),
        `no warn line: ${JSON.stringify(round.logs)}`,
      );
    });
  });
}

test("PR review: a finding that is not an object is counted as unreadable", async () => {
  await isolated(REPO, async () => {
    const round = await firstRound([
      "the key is committed",
      null,
      lined("P3", 20),
    ]);
    assert.equal(round.review.event, "COMMENT", round.review.body);
    assert.equal(round.conclusion, "neutral");
    assert.match(round.review.body, couldNotRead(2));
  });
});

test("PR review: a blocking finding still blocks next to an unreadable one", async () => {
  await isolated(REPO, async () => {
    const round = await firstRound([
      { ...lined("P2", 20), title: "" },
      lined("P0", 30),
    ]);
    assert.equal(round.review.event, "REQUEST_CHANGES", round.review.body);
    assert.match(round.review.body, couldNotRead(1));
  });
});

test("PR review: the parse log counts file-level and unreadable findings", async () => {
  await isolated(REPO, async () => {
    const round = await firstRound([
      lined("P2", 10),
      lined("P2", 20),
      lined("P2", 30),
      fileLevel("P2"),
      fileLevel("P3", { title: "The settings file has no owner" }),
      { ...lined("P2", 35), path: "" },
    ]);
    assert.ok(
      round.logs.some((line) =>
        [/file-level/i, /unreadable/i, /\b2\b/, /\b1\b/].every((part) =>
          part.test(line.message),
        ),
      ),
      `no parse line: ${JSON.stringify(round.logs)}`,
    );
  });
});

/** Closes the earlier finding about OTHER, under its label in the prompt. */
class ClosesOther extends FakeAiProvider {
  override async complete(request: AiRequest): Promise<AiResponse> {
    const label = /^(F\d+) · [^\n]*src\/settings\.ts/m.exec(
      request.prompt,
    )?.[1];
    assert.ok(label, `not asked about ${OTHER}:\n${request.prompt}`);
    return {
      ...(await super.complete(request)),
      text: answer([], [{ id: label, state: "closed" }]),
    };
  }
}

test("PR review: a file-level finding stays open until the model closes it", async () => {
  await isolated(REPO, async () => {
    await firstRound([fileLevel("P0"), lined("P2", 20)]);

    const silent = await prRound("job-2", new FakeAiProvider(answer([])));
    assert.equal(assertFileLevel(silent.rows, "P0", "blocking").state, "open");
    assert.ok(silent.review.body.includes(OTHER), silent.review.body);
    assert.equal(silent.review.event, "REQUEST_CHANGES", silent.review.body);

    const closed = await prRound("job-3", new ClosesOther(""));
    assert.equal(
      closed.rows.find((row) => row.path === OTHER)?.state,
      "closed",
      JSON.stringify(closed.rows),
    );
    assert.equal(closed.review.event, "APPROVE", closed.review.body);
  });
});

// --- push review -------------------------------------------------------------

async function pushConfig(extra: Record<string, unknown> = {}): Promise<void> {
  await writeUserConfig({
    ai: "openrouter",
    token: "key",
    lowModel: "fake/model",
    highModel: "fake/model",
    ...extra,
  });
}

async function runPush(source: "ci" | "app" = "ci"): Promise<string> {
  const queued = queuePush({
    repo: REPO,
    before: BEFORE,
    after: AFTER,
    ref: "refs/heads/main",
    source,
    revision: {
      title: "",
      description: "",
      baseLabel: "main",
      producer: "remote",
      files: [FILE, OTHER].map((path) => ({
        path,
        previousPath: null,
        status: "added",
        binary: false,
        additions: lines.length,
        deletions: 0,
        patch: PATCH,
      })),
    },
  });
  assert.ok(queued.kind === "enqueued", queued.kind);
  registerPushReviewHandlers();
  assert.ok(await claimAndRun(), "the push review never ran");
  return queued.reviewId;
}

/** GitHub as the App sees it, for a push that two open issues wait on. */
function fakeApi(checks: string[]): typeof fetch {
  const reply = (body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  return ((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const path = url.pathname;
    if (path.includes("/check-runs")) {
      checks.push(String(init?.body ?? ""));
    }
    if (path.endsWith("/access_tokens")) {
      return reply({ token: "t", expires_at: "2099-01-01T00:00:00Z" });
    }
    if (path.includes("/contents/")) {
      return reply({
        content: Buffer.from(`${lines.join("\n")}\n`).toString("base64"),
      });
    }
    if (path.endsWith("/commits")) return reply([{ sha: AFTER }]);
    if (/\/issues\/\d+$/.test(path)) {
      return reply({ state: init?.method === "PATCH" ? "closed" : "open" });
    }
    if (path.endsWith("/issues")) return reply({ number: 99 });
    return reply({ id: 1 });
  }) as typeof fetch;
}

async function pushWith(findings: unknown[], checks: string[] = []) {
  let rows: Stored[] = [];
  let result = "";
  await isolated(
    REPO,
    async () => {
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      await pushConfig({ githubAppId: "1", githubAppPrivateKey: privateKey });
      activateRepo(REPO, 7);
      markKnowledgeBuilt(REPO, "abc");
      await fakeAnswer(answer(findings));
      const reviewId = await runPush("app");
      rows = stored(reviewId);
      result = JSON.stringify(getPushResult(reviewId));
    },
    fakeApi(checks),
  );
  const conclusion = checks
    .map((body) => (body ? JSON.parse(body).conclusion : undefined))
    .filter(Boolean)
    .at(-1) as string | undefined;
  return { rows, result, conclusion, check: checks.join("\n") };
}

test("push review: a blocking finding with lineFrom 0 is kept", async () => {
  const push = await pushWith([
    fileLevel("P0", { lineFrom: 0 }),
    lined("P2", 20),
  ]);
  assert.equal(push.rows.length, 2, JSON.stringify(push.rows));
  assertFileLevel(push.rows, "P0", "blocking");
  assert.ok(push.result.includes(NOTE), push.result);
});

test("push review: an unreadable finding is reported and the check is neutral", async () => {
  const push = await pushWith([
    { ...lined("P1", 30), title: "" },
    lined("P3", 20),
  ]);
  assert.equal(push.rows.length, 1, JSON.stringify(push.rows));
  assert.equal(push.conclusion, "neutral", push.check);
  assert.match(`${push.check}\n${push.result}`, couldNotRead(1));
});

// --- remote review -----------------------------------------------------------

type RemoteRow = {
  state: string;
  severity: string;
  blocking: boolean;
  path: string;
  lineFrom: number;
  lineTo: number;
  body: string;
};

/** One remote review whose model answers `findings`, and its result. */
async function remoteWith(findings: unknown[]) {
  let out: { findings: RemoteRow[] } | undefined;
  // The server's review model is reached over HTTP, a fake on this machine.
  const reply = answer(findings);
  const provider = await startFakeOpenRouter("success", {
    chatContent: () => reply,
  });
  const realFetch = globalThis.fetch;
  const localOnly = ((input: unknown, init?: RequestInit) =>
    String(input).startsWith("http://127.0.0.1:")
      ? realFetch(input as string, init)
      : Promise.reject(
          new Error(`no network in this test: ${input}`),
        )) as typeof fetch;
  const run = async () => {
    setEnv("CM_OPENROUTER_URL", provider.url);
    await writeUserConfig({
      ai: "openrouter",
      token: "server-key",
      lowModel: "fake/model",
      highModel: "fake/model",
      auth: "gh",
    });
    activateRepo(REMOTE_REPO, undefined);
    markKnowledgeBuilt(REMOTE_REPO, "abc");
    registerRemoteReviewHandler();
    const { token } = await createRemoteToken("cli");
    const app = createApp({ password: "pw" });
    const base = JSON.parse(
      await readTextFile(
        new URL("../remote/fixtures/v1/submit.request.json", import.meta.url),
      ),
    ) as { revision: { files: Record<string, unknown>[] } };

    const round = async (n: number) => {
      // Each round is one new line longer, so there is something to review.
      const all = [...lines, ...Array.from({ length: n }, (_, i) => `// ${i}`)];
      const response = await app.fetch(
        new Request("http://localhost/api/remote/reviews", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            ...base,
            requestId: `550e8400-e29b-41d4-a716-44665544000${n}`,
            revision: {
              ...base.revision,
              files: [FILE, OTHER].map((path) => ({
                ...base.revision.files[0],
                path,
                additions: all.length,
                patch: patchOf(all),
              })),
            },
          }),
        }),
      );
      assert.equal(response.status, 202, await response.clone().text());
      const { jobId } = (await response.json()) as { jobId: string };
      assert.ok(await claimAndRun(), "the review never ran");
      const result = getRemoteSyncResult(jobId) as unknown as {
        findings: RemoteRow[];
      };
      assert.ok(result, `no result: ${getJob(jobId)?.error}`);
      return result;
    };
    out = await round(1);
  };
  try {
    await isolated(REMOTE_REPO, run, localOnly);
  } finally {
    await provider.close();
  }
  return out!;
}

test("remote review: a blocking finding with lineFrom 0 is kept", async () => {
  const result = await remoteWith([
    fileLevel("P0", { lineFrom: 0 }),
    lined("P2", 20),
  ]);
  assert.equal(result.findings.length, 2, JSON.stringify(result));
  const row = result.findings.find((item) => item.path === OTHER)!;
  assert.ok(row, JSON.stringify(result));
  assert.equal(row.severity, "P0");
  assert.equal(row.blocking, true);
  assert.ok(!(Number(row.lineFrom) > 0), `it has no line, got ${row.lineFrom}`);
  assert.ok(row.body.includes(NOTE), row.body);
});

test("remote review: an unreadable finding is reported", async () => {
  const result = await remoteWith([
    { ...lined("P1", 30), title: "" },
    lined("P3", 20),
  ]);
  assert.equal(result.findings.length, 1, JSON.stringify(result));
  assert.match(JSON.stringify(result), couldNotRead(1));
});
