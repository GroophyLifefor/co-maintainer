/** The whole `watch_comment` job, one run per way it can end. Each run is
 * compared as a whole with `watch_comments.expected.json`: the job's status,
 * its log lines, every GitHub call, every model request, the costs and the
 * maintainer notes. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { getJob } from "../store/jobs.ts";
import { insertWatchIssue } from "../store/watch.ts";
import { isolateTestFile, setEnvFor } from "../testing/locations.ts";
import {
  mkdirPath,
  readTextFile,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { cancel, claimAndRun, enqueue, getLogsSince } from "./jobs.ts";
import { registerWatchCommentHandler } from "./watch_comments.ts";

isolateTestFile();

const REPO = "acme/widgets";
const EXPECTED = new URL("./watch_comments.expected.json", import.meta.url);

type Call = { method: string; url: string; body?: unknown };
type Answer = { text: string; tool?: boolean } | { status: number };
type Scenario = {
  untracked?: boolean;
  noInstallation?: boolean;
  permission?: string;
  answeredBefore?: boolean;
  path?: string | null;
  /** GitHub answers 404 for an address that contains this. */
  missing?: string;
  /** The model's answers, in order. */
  ai?: Answer[];
  /** The job is canceled when a request for this address arrives. */
  cancelAt?: { url: string; nth: number };
};

function classified(forUs: boolean, kind: string): Answer {
  return { text: JSON.stringify({ forUs, kind }) };
}

const question = classified(true, "question");

const SCENARIOS: Record<string, Scenario> = {
  "the issue is not tracked": { untracked: true },
  "no installation covers the repository": { noInstallation: true },
  "the author has no write access": { permission: "read" },
  "the comment was already answered": { answeredBefore: true },
  "the comment is for somebody else": {
    ai: [classified(false, "question")],
  },
  "the comment is of no known kind": { ai: [classified(true, "other")] },
  "ignore gets a short reply": { ai: [classified(true, "ignore")] },
  "info gets a short reply": { ai: [classified(true, "info")] },
  "a question is answered": {
    ai: [question, { text: "Ask @owner. It pays twice." }],
  },
  "a question about an issue with no file": {
    path: null,
    ai: [question, { text: "It pays twice." }],
  },
  "a stop before the answer is asked for": {
    ai: [question],
    cancelAt: { url: "openrouter.ai", nth: 1 },
  },
  "a stop before the answer is posted": {
    ai: [question, { text: "It pays twice." }],
    cancelAt: { url: "openrouter.ai", nth: 2 },
  },
  "a stop between tool rounds keeps the cost": {
    ai: [question, { text: "", tool: true }],
    cancelAt: { url: "openrouter.ai", nth: 2 },
  },
  "a failed call after a tool round keeps the cost": {
    ai: [question, { text: "", tool: true }, { status: 401 }],
  },
  "an empty answer fails the job": { ai: [question, { text: "   " }] },
  "a permission that cannot be read counts as no access": {
    missing: "/permission",
  },
  "comments that cannot be listed do not stop the reply": {
    missing: "per_page",
    ai: [classified(true, "info")],
  },
  "a file that cannot be read is not in the prompt": {
    missing: "/contents/",
    ai: [question, { text: "It pays twice." }],
  },
  "a reply GitHub refuses fails the job": {
    missing: "/comments",
    ai: [question, { text: "It pays twice." }],
  },
};

function chatAnswer(answer: { text: string; tool?: boolean }): Response {
  const toolCalls = [
    {
      id: "call-1",
      type: "function",
      function: {
        name: "read-mermaid-syntaxes",
        arguments: '{"types":["flowchart"]}',
      },
    },
  ];
  return Response.json({
    model: "fake/model",
    choices: [
      {
        message: {
          role: "assistant",
          content: answer.text,
          ...(answer.tool ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20, cost: 0.5 },
  });
}

async function run(
  scenario: Scenario,
  privateKey: string,
): Promise<Record<string, unknown>> {
  const repos = tempDirSync();
  const realFetch = globalThis.fetch;
  const github: Call[] = [];
  const model: unknown[] = [];
  const answers = [...(scenario.ai ?? [])];
  const seen = new Map<string, number>();
  let jobId = "";
  const restore = setEnvFor({
    CM_APP_DB: `${tempDirSync()}/app.db`,
    CM_CONFIG_PATH: `${tempDirSync()}/config.json`,
    CM_REPOS_DIR: repos,
    // CI sets it to 1, which would answer instead of the requests pinned here.
    CM_FAKE_AI: "",
  });
  try {
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const stop = scenario.cancelAt;
      if (stop && url.includes(stop.url)) {
        seen.set(stop.url, (seen.get(stop.url) ?? 0) + 1);
        if (seen.get(stop.url) === stop.nth) cancel(jobId);
      }
      if (url.includes("openrouter.ai")) {
        model.push(body);
        const answer = answers.shift();
        assert.ok(answer, "one model call too many");
        return "status" in answer
          ? new Response("no such key", { status: answer.status })
          : chatAnswer(answer);
      }
      if (url.endsWith("/access_tokens")) {
        return Response.json({
          token: "app-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      const path = url.replace("https://api.github.com/", "");
      github.push({ method: init?.method ?? "GET", url: path, body });
      if (scenario.missing && path.includes(scenario.missing)) {
        return new Response("{}", { status: 404 });
      }
      if (path.endsWith("/installation")) {
        return new Response("{}", { status: 404 });
      }
      if (path.endsWith("/permission")) {
        return Response.json({ role_name: scenario.permission ?? "write" });
      }
      if (path.includes("/contents/")) {
        const file = "export function pay(amount) {\n  return amount * 2\n}\n";
        return Response.json({
          content: Buffer.from(file).toString("base64"),
        });
      }
      if (init?.method === "POST") return Response.json({ id: 5 });
      return Response.json(
        scenario.answeredBefore
          ? [{ body: "<!-- co-maintainer:watch-reply c-1 -->" }]
          : [],
      );
    }) as typeof fetch;
    await openAppDb();
    await writeUserConfig({
      ai: "openrouter",
      token: "key",
      lowModel: "fake/low",
      highModel: "fake/high",
      githubAppId: "1",
      githubAppPrivateKey: privateKey,
    });
    activateRepo(
      REPO,
      scenario.noInstallation ? (null as unknown as number) : 1,
    );
    await mkdirPath(`${repos}/${REPO}`, { recursive: true });
    await writeTextFile(`${repos}/${REPO}/PR_REVIEW_GUIDE.md`, "# Guide\n");
    if (!scenario.untracked) {
      insertWatchIssue({
        repo: REPO,
        issueNumber: 7,
        severity: "P1",
        title: "Refunds pay twice.",
        bodyMd: "The amount is doubled.",
        path: scenario.path === undefined ? "src/pay.ts" : scenario.path,
        lineFrom: 2,
        lineTo: 2,
        anchorText: null,
        reviewId: "r-1",
      });
    }
    registerWatchCommentHandler();
    jobId = enqueue({
      type: "watch_comment",
      repo: REPO,
      args: {
        issueNumber: 7,
        commentId: "c-1",
        author: "owner",
        body: "Why is this wrong?",
      },
    }).id;
    assert.ok(await claimAndRun(), "the job never ran");
    const job = getJob(jobId)!;
    return JSON.parse(
      JSON.stringify({
        status: job.status,
        error: job.error,
        logs: getLogsSince(jobId).map((l) => `${l.level}: ${l.message}`),
        github,
        model,
        costs: getAppDb()
          .prepare(
            "SELECT job, model, tokens_in, tokens_out, cost_usd FROM ai_costs ORDER BY rowid",
          )
          .all(),
        notes: getAppDb()
          .prepare(
            "SELECT issue_number, comment_id, author, kind, body FROM watch_notes",
          )
          .all(),
      }),
    );
  } finally {
    globalThis.fetch = realFetch;
    try {
      await closeAppDb();
    } finally {
      restore();
    }
  }
}

test("every way a watch comment job ends, as a whole", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const actual: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    actual[name] = await run(scenario, privateKey);
  }
  const expected = JSON.parse(await readTextFile(EXPECTED));
  for (const name of Object.keys(SCENARIOS)) {
    assert.deepEqual(actual[name], expected[name], name);
  }
});
