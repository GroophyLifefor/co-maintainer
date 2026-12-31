/** The remote flow's check list, pinned: every check's name, result, detail
 * and skip reason, in order. The sim is made up, with a different run, prompt,
 * call and stored row for every step, so a check that reads another step's
 * value changes its result or detail. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import remote from "./remote.ts";

type Row = [
  name: string,
  ok: boolean | undefined,
  detail: string,
  skipped?: string,
];

/** `app.db` with one job, review and finding per step. */
function database(path: string, steps: string[]) {
  const db = new DatabaseSync(path);
  try {
    for (const table of [
      "jobs (id, status, cancel_reason)",
      "reviews (id, job_id, kind, status, billed_to, findings_count, tokens_in)",
      "findings (id, review_id)",
      "remote_review_inputs (job_id)",
    ]) {
      db.exec(`CREATE TABLE ${table}`);
    }
    steps.forEach((_, at) => {
      db.prepare("INSERT INTO jobs VALUES (?, ?, ?)").run(
        `job-${at}`,
        `status${at}`,
        `reason${at}`,
      );
      db.prepare("INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        `review-${at}`,
        `job-${at}`,
        `kind${at}`,
        `done${at}`,
        `billed${at}`,
        at,
        at * 10,
      );
      for (let row = 0; row <= at; row++) {
        db.prepare("INSERT INTO findings VALUES (?, ?)").run(
          row,
          `review-${at}`,
        );
      }
    });
    db.prepare("INSERT INTO remote_review_inputs VALUES (?)").run("job-0");
  } finally {
    db.close();
  }
}

/** Everything the checks read about one step. `at` sets every value. */
function stepData(root: string, step: string, at: number) {
  const url = (path: string) => `https://remote.test/api/remote/${path}`;
  const call = (method: string, path: string, rest: object) => ({
    step,
    method,
    url: url(path),
    startMs: at * 100,
    ...rest,
  });
  const tool = { name: `codegraph-tool${at}`, arguments: { at } };
  return {
    run: {
      step,
      exitCode: at % 4,
      stdout: `out ${at}\n`.repeat(at + 1),
      stderr: `first line ${at}\nsecond`,
      json: {
        ok: true,
        mode: `mode${at}`,
        findings: [{ blocking: true, body: `NaN% ${at}`, title: `t${at}` }],
        remote: { jobId: `job-${at}` },
        usage: { tokensIn: at * 10, billedTo: `billed${at}` },
        push: { after: `after${at}` },
        error: { code: `code${at}` },
      },
      jobIds: [`job-${at}`],
      toolRuns: [{ argv: [`tool${at}`, "x"], cwd: root }],
      cwd: root,
    },
    remote: [
      call("POST", "handshake", {
        status: 400 + at,
        response: { features: ["byok", `feature${at}`] },
      }),
      call("POST", "reviews", {
        request: { push: { before: `before${at}`, ref: "refs/heads/main" } },
      }),
      call("POST", `reviews/job-${at}/sync`, {
        response: { status: "done", toolCalls: [tool] },
      }),
      call("DELETE", `reviews/job-${at}`, {}),
    ],
    ai: {
      step,
      job: "review_local",
      startMs: at * 100 + 1,
      request: { messages: [{ role: "tool", content: `answer ${at}\nrest` }] },
      response: {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    name: tool.name,
                    arguments: JSON.stringify(tool.arguments),
                  },
                },
              ],
            },
          },
        ],
      },
    },
    completions: ["review_local", "review_push"].map((job) => ({
      step,
      job,
      system: `system ${"s".repeat(at)}`,
      firstUser: `prompt ${"p".repeat(at)} DIFF: FILE: src/math.ts`,
    })),
    job: { step },
    wire: { step, kind: "ai", side: `side${at}`, key: `key${at}` },
  };
}

async function rows(mode: "fake" | "live", ran: boolean): Promise<Row[]> {
  const root = mkdtempSync(join(tmpdir(), "remote-checks-"));
  try {
    const steps = remote.steps.map((step) => step.name);
    const data = ran ? steps.map((step, at) => stepData(root, step, at)) : [];
    const appDb = join(root, "app.db");
    if (ran) database(appDb, steps);
    const made = ran
      ? {
          byokKey: "made-up-key",
          push: { before: "before0", after: "after0" },
          oldShape: {
            handshake: 201,
            submits: [
              { status: 202, jobId: "old-job-one" },
              { status: 203, jobId: "old-job-two" },
            ],
            final: { status: "failed" },
            syncs: 7,
          },
          tooLarge: { status: 414, body: {} },
          deleted: [{ status: 205, jobId: "job-x" }],
        }
      : { deleted: [] };
    const sim = {
      mode,
      state: {
        remote: {
          ...made,
          runs: new Map(data.map((item, at) => [steps[at]!, item.run])),
        },
        remoteWire: {
          calls: [
            ...data.map((item) => item.wire),
            ...data.map((item) => ({ ...item.wire, kind: "remote" })),
          ],
        },
        byokHeld: 3,
      },
      trace: {
        remote: data.flatMap((item) => item.remote),
        ai: data.map((item) => item.ai),
        completions: data.flatMap((item) => item.completions),
        jobs: data.map((item) => item.job),
        logs: [],
        github: [],
        webhooks: [],
      },
      github: {
        writesTo: () =>
          ran ? [{ step: "nowhere", body: "lerp returns b" }] : [],
      },
      world: { root, readConfig: () => ({}) },
      paths: { appDb, cacheDb: join(root, "cache.db"), reposDir: root },
      server: { remoteUrl: "https://remote.test" },
    };
    const results = await remote.checks!(sim as unknown as Sim);
    return results.map((result) => {
      const row: Row = [result.name, result.ok, result.detail ?? ""];
      if (result.skipped) row.push(result.skipped);
      return row;
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const MADE_UP: Row[] = [
  ["handshake advertises byok and push", false, 'features ["byok","feature2"]'],
  [
    "--json printed the server's result and exited 1 on a blocking finding",
    false,
    "exit 2 · 1 findings · job job-2",
  ],
  [
    "--json printed the server's result for the job",
    false,
    "exit 2 · job job-2",
  ],
  [
    "a finding keeps the title the model gave it",
    false,
    'title "t2"',
    "product bug: findingsMarkdownFromJson drops the JSON title, so every finding's title is its heading",
  ],
  [
    "the server reviewed with its own guides",
    false,
    "9 chars of system prompt",
  ],
  [
    "the server reviewed with the guide init wrote",
    false,
    "9 chars of system prompt, 0 of SKILL.md",
  ],
  ["the client's change reached the server's model", false, "33 chars"],
  [
    "every AI call came from the server, none from the client",
    false,
    "0 server calls · 15 from side0, side1, side2, side3, side4, side5, side6, side7, side8, side9, side10, side11, side12, side13, side14",
  ],
  [
    "every remote call came from the client",
    false,
    "15 calls · sides side0, side1, side2, side3, side4, side5, side6, side7, side8, side9, side10, side11, side12, side13, side14",
  ],
  [
    "the client ran exactly the tools the model asked for, in its checkout",
    false,
    'asked ["codegraph-tool2 {\\"at\\":2}"] · sent ["codegraph-tool2 {\\"at\\":2}"] · ran ["codegraph-tool2 [\\"x\\"]"]',
  ],
  [
    "the client ran exactly the tools the model asked for, whichever they were",
    true,
    'asked ["codegraph-tool2 {\\"at\\":2}"] · sent ["codegraph-tool2 {\\"at\\":2}"] · ran ["codegraph-tool2 [\\"x\\"]"]',
  ],
  [
    "no tool ran on the client that the server did not send",
    true,
    "15 runs · 15 sent over the whole flow",
  ],
  [
    "the tool's answer from the client reached the model",
    false,
    "1 tool messages · answer 2",
  ],
  ["the sync loop stopped at the first done answer", false, "1 syncs · 1 done"],
  [
    "the server stored the review and its finding, and dropped the job input",
    false,
    "review done2 · 3 findings · 1 inputs left",
  ],
  [
    "the server stored the review, billed it to the server, and dropped the job input",
    false,
    "review done2 · 1 inputs left",
  ],
  ["the second round carried the first finding over", false, "34 chars"],
  [
    "the second round still reports the finding the model kept open",
    false,
    "second review stored 3 findings · exit 3",
  ],
  [
    "human output: title, server log lines, the one-time notice",
    false,
    "exit 3 · 24 chars out",
  ],
  [
    "human output keeps the title, the server log lines and the one-time notice",
    false,
    "exit 3 · 24 chars out",
  ],
  [
    "the client's own key paid for its review",
    false,
    'exit 0 · keys ["key4"] · billed billed4',
  ],
  [
    "the client's own key paid for its review, whatever it found",
    false,
    'exit 0 · keys ["key4"] · billed billed4',
  ],
  [
    "the client's key was used, never stored",
    false,
    "stored in nothing · 0 trace entry (the submit) · 3 held in memory",
  ],
  [
    "push review exits 0 with a P1 and reports the range",
    false,
    "exit 1 · mode mode5 · 1 findings",
  ],
  ["push review exits 0 and reports the range", false, "exit 1 · mode mode5"],
  [
    "the push's diff reached the server's model, on the server's key",
    false,
    "1 AI calls",
  ],
  [
    "commit watch opened one issue for the P1 and stored a push review",
    false,
    "1 issues · review kind5 done5",
  ],
  [
    "a push review is stored, done and billed to the server",
    false,
    "review kind5 done5",
  ],
  [
    "a clean tree says so and sends nothing to the server",
    false,
    "exit 2 · 7 output lines · 4 remote calls · 1 AI calls",
  ],
  [
    "a bad token is refused with exit 2 and a hint",
    false,
    "exit 3 · first line 7",
  ],
  [
    "an unknown repository is refused with exit 2",
    false,
    "exit 0 · first line 8",
  ],
  [
    "a repository without guides is refused with exit 2",
    false,
    "exit 1 · handshake 409",
  ],
  [
    "a payload over the advertised limit is refused before it is sent",
    false,
    "exit 2 · code10 · 1 submits",
  ],
  ["the server refuses a body over its limit with 413", false, "status 414"],
  ["refusals started no job and no AI call", false, "5 jobs · 10 AI calls"],
  [
    "an old-shape request (the v1 fixtures) still gets a review",
    false,
    "handshake 201 · submit 202 · final failed after 7 syncs",
  ],
  [
    "a retried submit gets the same job, not a second one",
    false,
    'jobs ["old-job-","old-job-"] · 1 ran',
  ],
  [
    "a cancelled run stops the job and the client says so",
    false,
    "delete 205 · exit 1 code13 · job status13/reason13 · review done13",
  ],
  [
    "a cancelled review makes no further model call",
    false,
    "1 AI calls after the cancel · 1 AI calls in the timed-out review",
  ],
  [
    "a timed-out sync fails the client, and the server cancels the orphaned job",
    false,
    "exit 2 code14 · job status14/reason14 · review done14",
  ],
];

const EMPTY: Row[] = [
  ["handshake advertises byok and push", false, "features []"],
  [
    "--json printed the server's result and exited 1 on a blocking finding",
    false,
    "exit undefined · 0 findings · job none",
  ],
  [
    "--json printed the server's result for the job",
    false,
    "exit undefined · job none",
  ],
  [
    "a finding keeps the title the model gave it",
    false,
    "title null",
    "product bug: findingsMarkdownFromJson drops the JSON title, so every finding's title is its heading",
  ],
  ["the server reviewed with its own guides", false, "no review call"],
  ["the server reviewed with the guide init wrote", false, "no review call"],
  ["the client's change reached the server's model", false, "0 chars"],
  [
    "every AI call came from the server, none from the client",
    false,
    "0 server calls · 0 from nowhere else",
  ],
  ["every remote call came from the client", false, "0 calls · sides "],
  [
    "the client ran exactly the tools the model asked for, in its checkout",
    false,
    "asked [] · sent [] · ran []",
  ],
  [
    "the client ran exactly the tools the model asked for, whichever they were",
    true,
    "asked [] · sent [] · ran []",
  ],
  [
    "no tool ran on the client that the server did not send",
    true,
    "0 runs · 0 sent over the whole flow",
  ],
  [
    "the tool's answer from the client reached the model",
    false,
    "no tool message",
  ],
  ["the sync loop stopped at the first done answer", false, "0 syncs · 0 done"],
  [
    "the server stored the review and its finding, and dropped the job input",
    false,
    "review missing · 0 findings · 0 inputs left",
  ],
  [
    "the server stored the review, billed it to the server, and dropped the job input",
    false,
    "review missing · 0 inputs left",
  ],
  ["the second round carried the first finding over", false, "0 chars"],
  [
    "the second round still reports the finding the model kept open",
    false,
    "second review stored no findings · exit undefined",
  ],
  [
    "human output: title, server log lines, the one-time notice",
    false,
    "exit undefined · 0 chars out",
  ],
  [
    "human output keeps the title, the server log lines and the one-time notice",
    false,
    "exit undefined · 0 chars out",
  ],
  [
    "the client's own key paid for its review",
    false,
    "exit undefined · keys [] · billed ?",
  ],
  [
    "the client's own key paid for its review, whatever it found",
    false,
    "exit undefined · keys [] · billed ?",
  ],
  [
    "the client's key was used, never stored",
    false,
    "stored in (no key) · 0 trace entry (the submit) · -1 held in memory",
  ],
  [
    "push review exits 0 with a P1 and reports the range",
    false,
    "exit undefined · mode undefined · 0 findings",
  ],
  [
    "push review exits 0 and reports the range",
    false,
    "exit undefined · mode undefined",
  ],
  [
    "the push's diff reached the server's model, on the server's key",
    false,
    "0 AI calls",
  ],
  [
    "commit watch opened one issue for the P1 and stored a push review",
    false,
    "0 issues · review ? missing",
  ],
  [
    "a push review is stored, done and billed to the server",
    false,
    "review ? missing",
  ],
  [
    "a clean tree says so and sends nothing to the server",
    false,
    "exit undefined · 0 output lines · 0 remote calls · 0 AI calls",
  ],
  ["a bad token is refused with exit 2 and a hint", false, "exit undefined · "],
  ["an unknown repository is refused with exit 2", false, "exit undefined · "],
  [
    "a repository without guides is refused with exit 2",
    false,
    "exit undefined · handshake none",
  ],
  [
    "a payload over the advertised limit is refused before it is sent",
    false,
    "exit undefined ·  · 0 submits",
  ],
  [
    "the server refuses a body over its limit with 413",
    false,
    "status undefined",
  ],
  ["refusals started no job and no AI call", true, "0 jobs · 0 AI calls"],
  [
    "an old-shape request (the v1 fixtures) still gets a review",
    false,
    "handshake undefined · submit undefined · final undefined after undefined syncs",
  ],
  [
    "a retried submit gets the same job, not a second one",
    false,
    "jobs undefined · 0 ran",
  ],
  [
    "a cancelled run stops the job and the client says so",
    false,
    "delete undefined · exit undefined  · job undefined/undefined · review undefined",
  ],
  [
    "a cancelled review makes no further model call",
    false,
    "0 AI calls after the cancel · 0 AI calls in the timed-out review",
  ],
  [
    "a timed-out sync fails the client, and the server cancels the orphaned job",
    false,
    "exit undefined  · job undefined/undefined · review undefined",
  ],
];

/** The checks that rest on the scripted answers, and why a live run skips
 * each one. */
const LIVE_SKIPPED: Record<string, string> = {
  "--json printed the server's result and exited 1 on a blocking finding":
    "live AI: the finding, and so the exit code, is the model's",
  "a finding keeps the title the model gave it":
    "live AI: the title is the model's",
  "the server reviewed with its own guides":
    "live AI: the guide's wording is what the model wrote at init",
  "the client ran exactly the tools the model asked for, in its checkout":
    "live AI: a real model may not ask for a tool",
  "the tool's answer from the client reached the model":
    "live AI: a real model may not ask for a tool",
  "the server stored the review and its finding, and dropped the job input":
    "live AI: how many findings the model reports is its answer",
  "the second round carried the first finding over":
    "live AI: the carry-over follows the finding the model reported",
  "the second round still reports the finding the model kept open":
    "live AI: the findings are the model's",
  "human output: title, server log lines, the one-time notice":
    "live AI: the exit code follows the findings the model reports",
  "the client's own key paid for its review":
    "live AI: the exit code follows the findings the model reports",
  "the client's own key paid for its review, whatever it found":
    "live AI: a live run has one real key, so no second key can pay",
  "the client's key was used, never stored":
    "live AI: a live run has one real key, so no second key can pay",
  "push review exits 0 with a P1 and reports the range":
    "live AI: how many findings the model reports is its answer",
  "commit watch opened one issue for the P1 and stored a push review":
    "live AI: an issue follows from a P1 the model reports",
  "a cancelled run stops the job and the client says so":
    "live AI: the cancel lands while the client answers a tool call, and a real model may not ask for one",
  "a cancelled review makes no further model call":
    "live AI: the cancel needs a tool call a real model may not make",
};

function live(fake: Row[]): Row[] {
  return fake.map(([name, ok, detail, skipped]): Row => {
    const why = LIVE_SKIPPED[name];
    if (why) return [name, true, detail, why];
    return skipped ? [name, ok, detail, skipped] : [name, ok, detail];
  });
}

test("remote checks: the same list, in order, for a made-up run of every step", async () => {
  assert.deepEqual(await rows("fake", true), MADE_UP);
});

test("remote checks: the same list when no step left anything behind", async () => {
  assert.deepEqual(await rows("fake", false), EMPTY);
});

test("remote checks: a live run skips the same checks with the same reason", async () => {
  assert.deepEqual(await rows("live", true), live(MADE_UP));
  assert.deepEqual(await rows("live", false), live(EMPTY));
});
