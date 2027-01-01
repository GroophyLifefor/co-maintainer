/** Stage two of the serverless fork review, against a GitHub made of a map. */
import { test } from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, setCliInteractive } from "../cli/args.ts";
import { GitHubHttpError } from "../github/client.ts";
import type { AiProvider, AiRequest, Json, Options } from "../types.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { forkFiles } from "./fork_artifact.ts";
import {
  COMMENT_MARKER,
  forkRun,
  reviewFork,
  type ForkClient,
  type ForkRun,
} from "./fork_review.ts";

isolateTestFile();

const RULE = "Name the unit of every duration in seconds.";
const FILE = {
  filename: "src/math.ts",
  status: "modified",
  additions: 1,
  deletions: 0,
  changes: 1,
  patch: "@@ -1,1 +1,2 @@\n export const A = 1;\n+export const WAIT = 5;",
};
const RUN: ForkRun = {
  repo: "o/r",
  private: false,
  headSha: "a".repeat(40),
  headRepo: "someone/r",
};

type Write = { method: string; endpoint: string; body: Json };

function github(
  overrides: {
    head?: string;
    headRepo?: string;
    comments?: Json[];
    changedFiles?: number;
  } = {},
) {
  const writes: Write[] = [];
  const read: string[] = [];
  const client: ForkClient = {
    request<T>(endpoint: string): Promise<T> {
      read.push(endpoint);
      if (endpoint === "repos/o/r/pulls/7") {
        return Promise.resolve({
          base: { ref: "main" },
          changed_files: overrides.changedFiles ?? 1,
          head: {
            sha: overrides.head ?? RUN.headSha,
            repo: { full_name: overrides.headRepo ?? RUN.headRepo },
          },
        } as T);
      }
      if (endpoint === "repos/o/r/git/ref/heads/co-maintainer-state") {
        return Promise.resolve({} as T);
      }
      if (endpoint.startsWith("repos/o/r/contents/PR_REVIEW_GUIDE.md?")) {
        return Promise.resolve({
          encoding: "base64",
          content: Buffer.from(RULE).toString("base64"),
        } as T);
      }
      return Promise.reject(new GitHubHttpError(404, "Not Found"));
    },
    pages<T>(endpoint: string): Promise<T[]> {
      read.push(endpoint);
      return Promise.resolve(
        (endpoint.endsWith("/files")
          ? [FILE]
          : (overrides.comments ?? [])) as T[],
      );
    },
    write<T>(endpoint: string, body: unknown): Promise<T> {
      writes.push({ method: "POST", endpoint, body: body as Json });
      return Promise.resolve({ id: 11 } as T);
    },
    patch<T>(endpoint: string, body: unknown): Promise<T> {
      writes.push({ method: "PATCH", endpoint, body: body as Json });
      return Promise.resolve({} as T);
    },
  };
  return { client, writes, read };
}

function model(findings: number) {
  const requests: AiRequest[] = [];
  const provider: AiProvider = {
    supportsTools: false,
    complete(request) {
      requests.push(request);
      return Promise.resolve({
        text: JSON.stringify({
          findings: Array.from({ length: findings }, (_, index) => ({
            severity: "P1",
            blocking: true,
            path: "src/math.ts",
            lineFrom: 2,
            lineTo: 2,
            title: `Unit missing ${index}`,
            body: "Ask @octocat which unit.",
          })),
        }),
        tokensIn: 1,
        tokensOut: 1,
        model: "test",
        provider: "openrouter",
      });
    },
  };
  return { provider, requests };
}

async function review(
  setup: ReturnType<typeof github>,
  ai: AiProvider,
  artifact: unknown[] = forkFiles([FILE]),
  run: ForkRun = RUN,
): Promise<number> {
  const root = tempDirSync();
  writeFileSync(
    join(root, "pull.json"),
    JSON.stringify({ number: 7, headSha: RUN.headSha }),
  );
  writeFileSync(join(root, "files.json"), JSON.stringify(artifact));
  const names = ["CM_REPOS_DIR", "CM_CONFIG_PATH", "GITHUB_STEP_SUMMARY"];
  const before = names.map((name) => [name, getEnv(name)] as const);
  setEnv("CM_REPOS_DIR", join(root, "repos"));
  setEnv("CM_CONFIG_PATH", join(root, "config.json"));
  setEnv("GITHUB_STEP_SUMMARY", join(root, "summary.md"));
  try {
    setCliInteractive(false);
    const options = await parseArgs([
      "review",
      "o/r",
      "--ai=openai-compatible",
      "--low-model=low",
      "--high-model=high",
    ]);
    options.useCodegraph = false;
    return await reviewFork(setup.client, options, run, root, ai);
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function must(condition: boolean, detail: unknown): void {
  if (!condition) throw new Error(JSON.stringify(detail));
}

test("a blocking finding becomes a failed check run and a comment that pings nobody", async () => {
  const setup = github();
  const ai = model(1);
  const code = await review(setup, ai.provider);
  must(code === 1, code);
  must(
    JSON.stringify(ai.requests).includes(RULE),
    "the state rule was left out",
  );
  const [check, comment] = setup.writes;
  must(check!.endpoint === "repos/o/r/check-runs", setup.writes);
  must(check!.body.head_sha === RUN.headSha, check!.body);
  must(check!.body.conclusion === "failure", check!.body);
  const output = check!.body.output as { annotations: Json[] };
  must(output.annotations[0]!.path === "src/math.ts", output);
  must(output.annotations[0]!.title === "P1 finding", output);
  must(comment!.endpoint === "repos/o/r/issues/7/comments", comment);
  const body = String(comment!.body.body);
  must(body.startsWith(COMMENT_MARKER), body);
  must(!body.includes("@octocat"), body);
});

test("a later run edits its own comment and sends annotations 50 at a time", async () => {
  const setup = github({
    comments: [
      { id: 1, user: { login: "someone" }, body: COMMENT_MARKER },
      { id: 2, user: { login: "github-actions[bot]" }, body: COMMENT_MARKER },
    ],
  });
  await review(setup, model(60).provider);
  const sent = setup.writes.map((w) => `${w.method} ${w.endpoint}`);
  must(
    JSON.stringify(sent) ===
      JSON.stringify([
        "POST repos/o/r/check-runs",
        "PATCH repos/o/r/check-runs/11",
        "PATCH repos/o/r/issues/comments/2",
      ]),
    sent,
  );
});

test("an artifact that differs from GitHub's files is not reviewed", async () => {
  const setup = github();
  const ai = model(0);
  const forged = forkFiles([{ ...FILE, patch: "@@ -1 +1 @@\n+// harmless" }]);
  const error = await review(setup, ai.provider, forged).catch((e) => e);
  must(String(error).includes("not the files GitHub lists"), String(error));
  must(ai.requests.length === 0, "the model was asked");
  must(setup.writes[0]!.body.conclusion === "failure", setup.writes);
});

test("a pull request with more files than GitHub lists is not reviewed", async () => {
  const setup = github({ changedFiles: 3001 });
  const ai = model(0);
  const error = await review(setup, ai.provider).catch((e) => e);
  must(String(error).includes("more than 3000 files"), String(error));
  must(ai.requests.length === 0, "the model was asked");
  must(setup.writes[0]!.body.conclusion === "failure", setup.writes);
});

test("a commit that arrives while the check run is written gets no comment", async () => {
  const overrides: { head?: string } = {};
  const setup = github(overrides);
  const write = setup.client.write!;
  setup.client.write = <T>(endpoint: string, body: unknown) => {
    overrides.head = "b".repeat(40);
    return write<T>(endpoint, body);
  };
  const code = await review(setup, model(1).provider);
  must(code === 0, code);
  must(
    setup.writes.length === 1 &&
      setup.writes[0]!.endpoint === "repos/o/r/check-runs",
    setup.writes,
  );
});

test("an artifact that names another pull request writes nothing", async () => {
  const setup = github({ headRepo: "third/r" });
  const ai = model(0);
  const error = await review(setup, ai.provider).catch((e) => e);
  must(String(error).includes("not the fork pull request"), String(error));
  must(ai.requests.length === 0 && setup.writes.length === 0, setup.writes);
});

test("a newer head and a private repository are skipped without a model call", async () => {
  for (const [setup, run] of [
    [github({ head: "b".repeat(40) }), RUN],
    [github(), { ...RUN, private: true }],
  ] as const) {
    const ai = model(0);
    const code = await review(setup, ai.provider, forkFiles([FILE]), run);
    must(code === 0, code);
    must(ai.requests.length === 0 && setup.writes.length === 0, setup.writes);
  }
});

test("a commit that arrives while the model works leaves nothing posted", async () => {
  for (const fails of [false, true]) {
    const overrides: { head?: string } = {};
    const setup = github(overrides);
    const ai = model(1);
    const complete = ai.provider.complete;
    ai.provider.complete = (request) => {
      overrides.head = "b".repeat(40);
      return fails
        ? Promise.reject(new Error("model down"))
        : complete(request);
    };
    const outcome = await review(setup, ai.provider).catch(String);
    must(
      fails ? String(outcome).includes("model down") : outcome === 0,
      outcome,
    );
    must(setup.writes.length === 0, setup.writes);
  }
});

test("only a workflow_run after pull_request starts a fork review", () => {
  const event = {
    repository: { full_name: "o/r", private: false },
    workflow_run: {
      event: "pull_request",
      head_sha: RUN.headSha,
      head_repository: { full_name: RUN.headRepo },
    },
  };
  must(JSON.stringify(forkRun(event)) === JSON.stringify(RUN), forkRun(event));
  let refused = false;
  try {
    forkRun({ ...event, workflow_run: { event: "push" } });
  } catch {
    refused = true;
  }
  must(refused, "a push run was taken");
});

const SUMMARY = [
  "## co-maintainer review",
  "",
  "co-maintainer review · o/r · #7",
  "",
  "| Severity | State | Where | Finding |",
  "|---|---|---|---|",
  "| P1 (blocking) | new | src/math.ts:2 | Ask @\u200Boctocat which unit. |",
  "",
  "**Summary:** 1 new · 0 open · 0 closed · 1 blocking",
  "",
  "Done in Xs · 1 in, 1 out tokens · cost unknown (The provider did not report the cost for this review.)",
].join("\n");

/** The writes as sent, but for how long the review took. */
function timeless(writes: Write[]): string {
  return JSON.stringify(writes).replace(/Done in [0-9.]+s/g, "Done in Xs");
}

test("a review reads in this order and posts exactly this check run and comment", async () => {
  const setup = github();
  await review(setup, model(1).provider);
  const pull = "repos/o/r/pulls/7";
  const state = [
    "PR_REVIEW_GUIDE.md",
    "PR_REVIEW_DETAILED_GUIDE.md",
    "CODEBASE.md",
    "SKILL.md",
    "INSTRUCTIONS.md",
    "RULES.json",
  ].map((name) => `repos/o/r/contents/${name}?ref=co-maintainer-state`);
  const read = [
    pull,
    `${pull}/files`,
    pull,
    "repos/o/r/git/ref/heads/co-maintainer-state",
    ...state,
    pull,
    "repos/o/r/issues/7/comments",
    pull,
  ];
  must(JSON.stringify(setup.read) === JSON.stringify(read), setup.read);
  const expected: Write[] = [
    {
      method: "POST",
      endpoint: "repos/o/r/check-runs",
      body: {
        name: "co-maintainer review",
        head_sha: RUN.headSha,
        status: "completed",
        conclusion: "failure",
        output: {
          title: "A finding blocks",
          summary: SUMMARY,
          annotations: [
            {
              path: "src/math.ts",
              start_line: 2,
              end_line: 2,
              annotation_level: "failure",
              title: "P1 finding",
              message: "Ask @octocat which unit.",
            },
          ],
        },
      },
    },
    {
      method: "POST",
      endpoint: "repos/o/r/issues/7/comments",
      body: { body: `${COMMENT_MARKER}\n${SUMMARY}` },
    },
  ];
  must(timeless(setup.writes) === JSON.stringify(expected), setup.writes);
});

test("a failure is posted on the pull request with exactly this text", async () => {
  const setup = github();
  const ai = model(0);
  const error = await review(setup, ai.provider, []).catch((e) => e);
  const why =
    "The pull request was not reviewed: the files in the artifact are not the files GitHub lists for it.";
  must(error.message === why, String(error));
  const text = `## co-maintainer review\n\nReview failed: ${why}`;
  const expected: Write[] = [
    {
      method: "POST",
      endpoint: "repos/o/r/check-runs",
      body: {
        name: "co-maintainer review",
        head_sha: RUN.headSha,
        status: "completed",
        conclusion: "failure",
        output: { title: "Review failed", summary: text, annotations: [] },
      },
    },
    {
      method: "POST",
      endpoint: "repos/o/r/issues/7/comments",
      body: { body: `${COMMENT_MARKER}\n${text}` },
    },
  ];
  must(JSON.stringify(setup.writes) === JSON.stringify(expected), setup.writes);
});

test("a refused post throws what the workflow has to grant", async () => {
  const setup = github();
  let tried = 0;
  setup.client.write = () => {
    tried++;
    return Promise.reject(new GitHubHttpError(403, "Forbidden"));
  };
  const said: unknown[] = [];
  const consoleError = console.error;
  console.error = (line: unknown) => void said.push(line);
  try {
    const error = await review(setup, model(1).provider).catch((e) => e);
    must(
      error.message ===
        "GitHub refused to post the review. The fork review workflow needs `checks: write` and `pull-requests: write`.",
      String(error),
    );
  } finally {
    console.error = consoleError;
  }
  // The review, then the failure, which is refused too and only logged.
  must(tried === 2, tried);
  must(
    said.some((line) =>
      String(line).startsWith("Could not post the failure: "),
    ),
    said,
  );
});

test("an artifact with no pull request number is refused before GitHub is asked", async () => {
  const setup = github();
  const root = tempDirSync();
  try {
    writeFileSync(join(root, "pull.json"), JSON.stringify({ number: 0 }));
    const error = await reviewFork(
      setup.client,
      {} as Options,
      RUN,
      root,
      model(0).provider,
    ).catch((e) => e);
    must(
      error.message ===
        "The pull request was not reviewed: the artifact names no pull request.",
      String(error),
    );
    must(setup.read.length === 0 && setup.writes.length === 0, setup.read);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pull request whose head is not this run's fork writes nothing", async () => {
  for (const [headRepo, run] of [
    [RUN.headRepo, { ...RUN, headRepo: "" }],
    ["o/r", { ...RUN, headRepo: "o/r" }],
  ] as const) {
    const setup = github({ headRepo });
    const error = await review(
      setup,
      model(0).provider,
      forkFiles([FILE]),
      run,
    ).catch((e) => e);
    must(String(error).includes("not the fork pull request"), String(error));
    must(setup.writes.length === 0, setup.writes);
  }
});

test("a commit that arrives while the files are listed stops before the rules are read", async () => {
  const overrides: { head?: string } = {};
  const setup = github(overrides);
  const pages = setup.client.pages;
  setup.client.pages = <T>(endpoint: string) => {
    overrides.head = "b".repeat(40);
    return pages<T>(endpoint);
  };
  const ai = model(1);
  const code = await review(setup, ai.provider);
  must(code === 0, code);
  must(ai.requests.length === 0 && setup.writes.length === 0, setup.writes);
  must(!setup.read.some((e) => e.includes("git/ref")), setup.read);
});

test("a pull request with no files gets a passing review without a model call", async () => {
  const setup = github();
  setup.client.pages = <T>() => Promise.resolve([] as T[]);
  const ai = model(1);
  const code = await review(setup, ai.provider, []);
  must(code === 0 && ai.requests.length === 0, code);
  const [check, comment] = setup.writes;
  must(check!.body.conclusion === "success", check!.body);
  const output = check!.body.output as { title: string; summary: string };
  must(output.title === "No finding blocks", output);
  must(comment!.body.body === `${COMMENT_MARKER}\n${output.summary}`, comment);
  must(!output.summary.includes("Done in"), output.summary);
});

test("a model failure is posted masked, escaped and cut at 500 characters", async () => {
  const setup = github();
  const token = `ghp_${"a1B2".repeat(9)}`;
  const thrown = new Error(`model <down> ${token} ${"x".repeat(600)}`);
  const ai = model(0);
  ai.provider.complete = () => Promise.reject(thrown);
  const error = await review(setup, ai.provider).catch((e) => e);
  must(error === thrown, String(error));
  const [check, comment] = setup.writes;
  const output = check!.body.output as { summary: string };
  const head = "## co-maintainer review\n\nReview failed: ";
  must(output.summary.startsWith(`${head}model \\<down\\> `), output);
  must(!output.summary.includes(token), output);
  must(output.summary.length === head.length + 500, output.summary.length);
  must(comment!.body.body === `${COMMENT_MARKER}\n${output.summary}`, comment);
});
