/** A review is never posted as APPROVE while a stored blocking finding of the
 * pull request is open, whatever left it open. The stored severity and
 * blocking state decide, not the title of the row. Rounds run through the
 * real review job with a fake GitHub and a fake model. */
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
import { listFindingsForPr, listFindingsForReview } from "../store/findings.ts";
import { runReviewJob } from "./review.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
} from "../types.ts";
import type { FindingRow, JobRow } from "../store/rows.ts";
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

/** Blocking is decided by the model in one and by severity in the other. */
const MODEL_REPO = "acme/widgets";
const SEVERITY_REPO = "acme/strict";

async function withRepos(fn: () => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  const offline = offlineEnv(dir);
  await writeTextFile(
    `${dir}/config.json`,
    JSON.stringify({
      repos: { [SEVERITY_REPO]: { reviewBlocking: "severity" } },
    }),
  );
  try {
    await openAppDb();
    for (const [index, repo] of [MODEL_REPO, SEVERITY_REPO].entries()) {
      await mkdirPath(`${dir}/repos/${repo}`, { recursive: true });
      await writeTextFile(
        `${dir}/repos/${repo}/PR_REVIEW_GUIDE.md`,
        "# guide\nKeep helpers honest.\n",
      );
      activateRepo(repo, index + 7);
      updateRepoSettings(repo, { review_scope: "whole-pr" });
      markKnowledgeBuilt(repo, "base1");
    }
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
  private repo: string;
  private pr: number;
  private head: string;
  private files: Json[];

  constructor(repo: string, pr: number, head: string, files: Json[]) {
    this.repo = repo;
    this.pr = pr;
    this.head = head;
    this.files = files;
  }

  request<T>(endpoint: string): Promise<T> {
    if (endpoint === `repos/${this.repo}/pulls/${this.pr}`) {
      return Promise.resolve({
        number: this.pr,
        title: "Change",
        body: "",
        state: "open",
        head: { sha: this.head, repo: { full_name: this.repo } },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    return Promise.reject(new Error(`unexpected request ${endpoint}`));
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint === `repos/${this.repo}/pulls/${this.pr}/files`) {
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

  updateCheckRun<T>(): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }

  review(): { event: string; body: string } {
    const posted = this.writes.filter((write) =>
      write.endpoint.endsWith(`/pulls/${this.pr}/reviews`),
    );
    assert.equal(posted.length, 1, JSON.stringify(this.writes));
    return {
      event: String(posted[0]!.body.event),
      body: String(posted[0]!.body.body),
    };
  }
}

type Said = {
  severity: string;
  blocking: boolean;
  path: string;
  line: number;
  symbol: string;
  body: string;
};

/** Answers with `findings`, and with a verdict for each earlier finding the
 * prompt lists, as far as `verdict` gives one. */
class FakeModel implements AiProvider {
  private findings: Said[];
  private verdict: (id: string) => "open" | "closed" | undefined;

  constructor(
    findings: Said[],
    verdict: (id: string) => "open" | "closed" | undefined,
  ) {
    this.findings = findings;
    this.verdict = verdict;
  }

  complete(request: AiRequest): Promise<AiResponse> {
    const ids = [...String(request.prompt).matchAll(/^(F\d+) · /gm)].map(
      (match) => match[1]!,
    );
    const previousFindings = ids.flatMap((id) => {
      const state = this.verdict(id);
      return state ? [{ id, state }] : [];
    });
    return Promise.resolve({
      text: JSON.stringify({
        findings: this.findings.map((item) => ({
          severity: item.severity,
          blocking: item.blocking,
          path: item.path,
          lineFrom: item.line,
          lineTo: item.line,
          symbol: item.symbol,
          title: `Defect in ${item.symbol}`,
          body: item.body,
        })),
        previousFindings,
      }),
      tokensIn: 1,
      tokensOut: 1,
      provider: "openrouter",
      model: "test",
    });
  }
}

type Posted = { event: string; body: string; reviewId: string };

let jobs = 0;

async function review(input: {
  repo: string;
  pr: number;
  round: number;
  files: Json[];
  findings?: Said[];
  verdict?: (id: string) => "open" | "closed" | undefined;
}): Promise<Posted> {
  const { repo, pr, round, files } = input;
  const id = `job-${++jobs}`;
  const args = { trigger: round === 1 ? "opened" : "synchronize" };
  insertJob({ id, type: "review", repo, prNumber: pr, args });
  // Claimed, so the next round can be queued for the same pull request.
  claimJob(id);
  const job: JobRow = {
    id,
    type: "review",
    repo,
    pr_number: pr,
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
  const github = new FakeGithub(repo, pr, `head-${pr}-${round}`, files);
  const model = new FakeModel(
    input.findings ?? [],
    input.verdict ?? (() => undefined),
  );
  await runReviewJob(job, () => {}, github, model);
  return { ...github.review(), reviewId: getReviewByJobId(id)!.id };
}

/** Lines 4 and 6 keep their text from round to round, so a finding on them is
 * found again. Line 5 changes with `version`. */
function file(
  path: string,
  key: string,
  version: number,
  previousPath?: string,
): Json {
  return {
    filename: path,
    status: previousPath ? "renamed" : "modified",
    ...(previousPath ? { previous_filename: previousPath } : {}),
    patch: `@@ -4 +4,3 @@\n-old\n+first_${key}()\n+value_${key}(${version})\n+last_${key}()`,
    additions: 3,
    deletions: 1,
    changes: 4,
  };
}

function said(
  path: string,
  symbol: string,
  severity: string,
  blocking: boolean,
  line = 4,
): Said {
  return {
    severity,
    blocking,
    path,
    line,
    symbol,
    body: `Body sentence about ${symbol}.`,
  };
}

function openRows(reviewId: string): FindingRow[] {
  return listFindingsForReview(reviewId).filter(
    (row) => row.state !== "closed",
  );
}

/** Whether a line of the body, other than the finding's entry in the summary
 * (which carries its text), names its path and its title. */
function namesHeld(body: string, row: FindingRow): boolean {
  const symbol = /`([^`]+)`\s*$/.exec(row.title)?.[1];
  assert.ok(symbol, `no symbol in the stored title ${row.title}`);
  const text = row.body_md.split("\n")[0]!;
  return body
    .split("\n")
    .some(
      (line) =>
        line.includes(row.path!) &&
        line.includes(symbol) &&
        !line.includes(text),
    );
}

test("an open blocking finding rewritten as non-blocking holds the approval and is named", async () => {
  await withRepos(async () => {
    const first = await review({
      repo: MODEL_REPO,
      pr: 1,
      round: 1,
      files: [file("src/a.ts", "a", 1), file("src/b.ts", "b", 1)],
      findings: [
        said("src/a.ts", "alphaRetry()", "P1", true),
        said("src/b.ts", "bravoLock()", "P1", true),
      ],
    });
    assert.equal(first.event, "REQUEST_CHANGES", first.body);

    const second = await review({
      repo: MODEL_REPO,
      pr: 1,
      round: 2,
      files: [file("src/a.ts", "a", 2), file("src/b.ts", "b", 2)],
      findings: [
        said("src/a.ts", "alphaName()", "P3", false),
        said("src/b.ts", "bravoName()", "P3", false),
      ],
      verdict: () => "open",
    });
    const open = openRows(second.reviewId);
    assert.equal(open.length, 2);
    assert.equal(second.event, "COMMENT", second.body);
    for (const row of open) {
      assert.ok(
        namesHeld(second.body, row),
        `no line names ${row.path} and ${row.title}:\n${second.body}`,
      );
    }
  });
});

test("with no open blocking finding the event is the one posted before", async () => {
  await withRepos(async () => {
    const files = [file("src/a.ts", "a", 1), file("src/b.ts", "b", 1)];
    const clean = await review({ repo: MODEL_REPO, pr: 2, round: 1, files });
    assert.equal(clean.event, "APPROVE", clean.body);

    // A P1 the model calls non-blocking does not block in model mode.
    for (const round of [1, 2]) {
      const posted = await review({
        repo: MODEL_REPO,
        pr: 3,
        round,
        files,
        findings:
          round === 1 ? [said("src/a.ts", "alphaName()", "P1", false)] : [],
      });
      assert.equal(openRows(posted.reviewId).length, 1);
      assert.equal(posted.event, "APPROVE", posted.body);
    }

    // A blocking finding the model closes.
    const blocking = [said("src/a.ts", "alphaRetry()", "P1", true)];
    await review({
      repo: SEVERITY_REPO,
      pr: 4,
      round: 1,
      files,
      findings: blocking,
    });
    const closed = await review({
      repo: SEVERITY_REPO,
      pr: 4,
      round: 2,
      files: [file("src/a.ts", "a", 2), file("src/b.ts", "b", 1)],
      verdict: () => "closed",
    });
    assert.equal(openRows(closed.reviewId).length, 0);
    assert.equal(closed.event, "APPROVE", closed.body);

    // A blocking finding whose file left the diff.
    await review({
      repo: MODEL_REPO,
      pr: 5,
      round: 1,
      files,
      findings: blocking,
    });
    const gone = await review({
      repo: MODEL_REPO,
      pr: 5,
      round: 2,
      files: [file("src/b.ts", "b", 1)],
    });
    assert.equal(openRows(gone.reviewId).length, 0);
    assert.equal(gone.event, "APPROVE", gone.body);

    // A blocking finding that stays as it was still requests changes.
    await review({
      repo: MODEL_REPO,
      pr: 6,
      round: 1,
      files,
      findings: blocking,
    });
    const standing = await review({
      repo: MODEL_REPO,
      pr: 6,
      round: 2,
      files,
    });
    assert.equal(standing.event, "REQUEST_CHANGES", standing.body);
  });
});

const SEED = 705;
const HISTORIES = 80;
const SEVERITIES = ["P0", "P1", "P1", "P2", "P3", "P3"];

/** A small seeded generator (mulberry32), so every run makes the same
 * histories. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number): boolean => next() < p,
    pick: <T>(items: T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

/** Whether a stored row blocks. By severity: P0 and P1. By the model: a P0,
 * or a finding stored as blocking in this round or in one it was carried
 * from, whatever a later text says about the same lines. */
function storedBlocking(
  row: FindingRow,
  bySeverity: boolean,
  rows: Map<string, FindingRow>,
): boolean {
  if (row.severity === "P0") return true;
  if (bySeverity) return row.severity === "P1";
  for (
    let item: FindingRow | undefined = row;
    item;
    item = item.carried_from_finding_id
      ? rows.get(item.carried_from_finding_id)
      : undefined
  ) {
    if (/· blocking\]/.test(item.title)) return true;
  }
  return false;
}

test(`no round approves over an open blocking finding (seed ${SEED}, ${HISTORIES} histories)`, async (t) => {
  await withRepos(async () => {
    const random = generator(SEED);
    const violations: string[] = [];
    const seen = {
      rounds: 0,
      approvals: 0,
      openBlocking: 0,
      renames: 0,
      leftDiff: 0,
      onOpenLines: 0,
      closedByVerdict: 0,
    };
    let symbols = 0;
    for (let history = 1; history <= HISTORIES; history++) {
      const bySeverity = random.chance(0.3);
      const repo = bySeverity ? SEVERITY_REPO : MODEL_REPO;
      const pr = 100 + history;
      const state = ["a", "b", "c"].map((key) => ({
        key,
        path: `src/${key}.ts`,
        previous: undefined as string | undefined,
        version: 1,
        inDiff: true,
      }));
      const rounds = random.pick([2, 3]);
      let open: FindingRow[] = [];
      const steps: string[] = [];
      for (let round = 1; round <= rounds; round++) {
        if (round > 1) {
          for (const item of state) {
            if (random.chance(0.5)) item.version++;
            if (item.inDiff && random.chance(0.15)) {
              item.previous ??= item.path;
              item.path = `src/${item.key}_r${round}.ts`;
              seen.renames++;
              steps.push(`r${round} rename ${item.key}`);
            }
            const others = state.filter((other) => other.inDiff).length;
            if (item.inDiff && others > 1 && random.chance(0.12)) {
              item.inDiff = false;
              seen.leftDiff++;
              steps.push(`r${round} ${item.key} leaves the diff`);
            }
          }
        }
        const present = state.filter((item) => item.inDiff);
        const findings: Said[] = [];
        const add = (path: string, line: number) => {
          const item = said(
            path,
            `symbol${++symbols}()`,
            random.pick(SEVERITIES),
            random.chance(0.5),
            line,
          );
          findings.push(item);
          steps.push(
            `r${round} ${item.severity} ${item.blocking ? "blocking" : "non-blocking"} ${path}:${line}`,
          );
        };
        for (const row of open) {
          const target = present.find(
            (item) => item.path === row.path || item.previous === row.path,
          );
          if (target && row.line_from && random.chance(0.35)) {
            add(target.path, row.line_from);
            seen.onOpenLines++;
          }
        }
        if (round === 1 || random.chance(0.25)) {
          add(random.pick(present).path, random.pick([4, 6]));
        }
        const posted = await review({
          repo,
          pr,
          round,
          files: present.map((item) =>
            file(item.path, item.key, item.version, item.previous),
          ),
          findings,
          verdict: (id) => {
            const verdict = random.pick([
              "open",
              "open",
              "closed",
              undefined,
            ] as const);
            if (verdict === "closed") seen.closedByVerdict++;
            steps.push(`r${round} ${id} ${verdict ?? "no verdict"}`);
            return verdict;
          },
        });
        const rows = new Map(
          listFindingsForPr(repo, pr).map((row) => [row.id, row]),
        );
        open = openRows(posted.reviewId);
        const blocking = open.filter((row) =>
          storedBlocking(row, bySeverity, rows),
        );
        seen.rounds++;
        if (posted.event === "APPROVE") seen.approvals++;
        if (blocking.length > 0) seen.openBlocking++;
        if (posted.event === "APPROVE" && blocking.length > 0) {
          violations.push(
            `history ${history} (${bySeverity ? "severity" : "model"} mode) round ${round}: APPROVE over ${blocking.map((row) => `${row.severity} ${row.path} ${row.title}`).join(", ")} [${steps.join(" | ")}]`,
          );
        }
      }
    }
    const report = `seed ${SEED}, ${HISTORIES} histories, ${Object.entries(seen)
      .map(([name, count]) => `${name} ${count}`)
      .join(", ")}, violations ${violations.length}`;
    t.diagnostic(report);
    // The histories must reach what they are made to check.
    for (const [name, count] of Object.entries(seen)) {
      assert.ok(count >= 5, `too few ${name}: ${report}`);
    }
    assert.deepEqual(violations, [], report);
  });
});
