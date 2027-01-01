/** A pull-request review tries a failed model call again.
 *
 * The App review job runs with its own provider, the one the saved config
 * names. Only `fetch` is scripted, so every model call is one the product
 * really sends, and the waits run on a mocked timer. */
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { mock, test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { getJob, insertJob } from "../store/jobs.ts";
import { getReviewByJobId } from "../store/reviews.ts";
import { FAKE_REVIEW_JSON } from "../ai/fake.ts";
import { anthropicError } from "../ai/anthropic.ts";
import { openAiError } from "../ai/openai.ts";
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

const realSetTimeout = globalThis.setTimeout;
const settle = (ms = 100) =>
  new Promise<void>((resolve) => realSetTimeout(resolve, ms));

type Provider = "anthropic" | "openai" | "openrouter";

/** One scripted answer to a model call. `network` fails the request itself. */
type Answer =
  | "review"
  | "network"
  | { status: number; retryAfter?: string; message?: string };

function errorBody(answer: { status?: number; message?: string }): string {
  return JSON.stringify({
    error: { message: answer.message ?? "the provider is busy" },
  });
}

function reviewBody(provider: Provider): string {
  if (provider === "anthropic") {
    return JSON.stringify({
      content: [{ type: "text", text: FAKE_REVIEW_JSON }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }
  if (provider === "openai") {
    return JSON.stringify({
      status: "completed",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: FAKE_REVIEW_JSON }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }
  return JSON.stringify({
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: FAKE_REVIEW_JSON },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 },
  });
}

class FakeGithub implements GitHubClient {
  posted: string[] = [];

  request<T>(endpoint: string): Promise<T> {
    if (endpoint.includes("/pulls/1") && !endpoint.includes("/files")) {
      return Promise.resolve({
        title: "Change",
        body: "",
        state: "open",
        head: { sha: "head1" },
        base: { sha: "base1", ref: "main" },
      } as T);
    }
    throw new Error(`unexpected request ${endpoint}`);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    const files: Json[] = [{ filename: "src/app.ts", patch: "@@ -4 +4 @@" }];
    return Promise.resolve((endpoint.includes("/files") ? files : []) as T[]);
  }

  write<T>(endpoint: string, _body: unknown): Promise<T> {
    this.posted.push(endpoint);
    return Promise.resolve({ id: 1000 + this.posted.length } as T);
  }

  patch<T>(endpoint: string, body: unknown): Promise<T> {
    return this.write<T>(endpoint, body);
  }

  createCheckRun<T>(_endpoint: string, _body: unknown): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }

  updateCheckRun<T>(_endpoint: string, _body: unknown): Promise<T> {
    return Promise.resolve({ id: 9001 } as T);
  }
}

type Run = {
  github: FakeGithub;
  /** Model calls made so far. */
  calls: () => number;
  /** The job has ended, with `error()` when it failed. */
  done: () => boolean;
  error: () => Error | undefined;
  /** Every line of the job log and the console. */
  lines: string[];
  cancel: AbortController;
  /** Lets the job run to its end, moving the mocked clock as it waits. */
  finish: () => Promise<void>;
  /** Waits, in real time, until the job makes model call number `n`. */
  reached: (n: number) => Promise<void>;
};

const ENV = [
  "CM_APP_DB",
  "CM_REPOS_DIR",
  "CM_CONFIG_PATH",
  "CM_FAKE_AI",
  "CM_FAKE_AI_DIR",
  "CO_MAINTAINER_AI",
  "CO_MAINTAINER_TOKEN",
];

/** What the clean-up gives back, recorded by each step as it takes it. */
type Held = {
  env: (readonly [string, string | undefined])[];
  consoles: { mock: { restore: () => void } }[];
  dir?: string;
  offline?: ReturnType<typeof offlineEnv>;
};

/** Points the app at a new temporary folder, away from the network. */
function isolateEnvironment(held: Held): string {
  const dir = tempDirSync();
  held.dir = dir;
  for (const name of ENV) deleteEnv(name);
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  held.offline = offlineEnv(dir);
  return dir;
}

function captureConsole(held: Held, lines: string[]): void {
  for (const name of ["log", "info", "warn", "error"] as const) {
    held.consoles.push(
      mock.method(console, name, (...parts: unknown[]) => {
        lines.push(parts.map(String).join(" "));
      }),
    );
  }
}

type Clock = {
  mocked: () => boolean;
  mock: () => void;
  unmock: () => void;
};

function retryClock(): Clock {
  let mocked = false;
  return {
    mocked: () => mocked,
    mock: () => {
      if (mocked) return;
      mock.timers.enable({ apis: ["setTimeout"] });
      syncBuiltinESMExports();
      mocked = true;
    },
    unmock: () => {
      if (mocked) mock.timers.reset();
      mocked = false;
      // A wait imported from node:timers/promises follows the mock too.
      syncBuiltinESMExports();
    },
  };
}

function modelAnswer(provider: Provider, answer: Answer): Promise<Response> {
  if (answer === "network") {
    return Promise.reject(new TypeError("fetch failed"));
  }
  if (answer === "review") {
    return Promise.resolve(new Response(reviewBody(provider), { status: 200 }));
  }
  return Promise.resolve(
    new Response(errorBody(answer), {
      status: answer.status,
      headers: answer.retryAfter
        ? { "retry-after": answer.retryAfter }
        : undefined,
    }),
  );
}

/** Answers the model calls from the script and returns a call counter. */
function serveModel(
  provider: Provider,
  answers: Answer[],
  clock: Clock,
): () => number {
  let calls = 0;
  const refused = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (!/\/(messages|responses|chat\/completions)$/.test(url)) {
      return refused(url, init);
    }
    const answer = answers[calls++] ?? "review";
    // The clock is mocked from the first failed call to the last answer.
    if (calls >= answers.length) clock.unmock();
    else clock.mock();
    return modelAnswer(provider, answer);
  }) as typeof fetch;
  return () => calls;
}

/** The files and database rows of one queued review of acme/widgets#1. */
async function queueReviewJob(
  dir: string,
  provider: Provider,
): Promise<JobRow> {
  await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
    "# guide\nKeep helpers honest.\n",
  );
  await writeTextFile(
    `${dir}/config.json`,
    JSON.stringify({
      ai: provider,
      token: "fake-key",
      lowModel: "fake-model",
      highModel: "fake-model",
    }),
  );
  await openAppDb();
  activateRepo("acme/widgets", 7);
  markKnowledgeBuilt("acme/widgets", "head1");
  insertJob({
    id: "job-retry",
    type: "review",
    repo: "acme/widgets",
    prNumber: 1,
    args: { trigger: "opened" },
  });
  return getJob("job-retry")!;
}

/** Starts the review job and gives the check its handle on it. */
function startReview(
  job: JobRow,
  lines: string[],
  cancel: AbortController,
  clock: Clock,
  calls: () => number,
): Run {
  const github = new FakeGithub();
  let done = false;
  let error: Error | undefined;
  const running = runReviewJob(
    job,
    (_phase, message) => lines.push(message),
    github,
    undefined,
    cancel.signal,
  ).then(
    () => {
      done = true;
    },
    (failure: Error) => {
      done = true;
      error = failure;
    },
  );
  return {
    github,
    calls,
    done: () => done,
    error: () => error,
    lines,
    cancel,
    finish: async () => {
      for (let step = 0; step < 300 && !done; step++) {
        await settle(20);
        if (clock.mocked()) mock.timers.tick(1000);
      }
      assert.ok(done, `the review never ended, ${calls()} calls`);
      await running;
    },
    reached: async (n) => {
      for (let step = 0; step < 500 && calls() < n && !done; step++) {
        await settle(10);
      }
      assert.equal(calls(), n, `model call ${n} was not made`);
      await settle();
    },
  };
}

async function cleanUp(
  held: Held,
  clock: Clock,
  cancel: AbortController,
): Promise<void> {
  // No step may skip the ones after it, even if it throws.
  const steps: (() => unknown)[] = [
    clock.unmock,
    // unmock stops short of this when the timer reset throws.
    () => syncBuiltinESMExports(),
    () => cancel.abort(),
    ...held.consoles.map((spy) => () => spy.mock.restore()),
    () => closeAppDb(),
    () => held.offline?.restore(),
    ...held.env.map(([name, value]) => () => {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }),
    () => held.dir && removePath(held.dir, { recursive: true }),
  ];
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (failure) {
      failures.push(failure);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "the review test cleanup failed");
  }
}

async function review(
  provider: Provider,
  answers: Answer[],
  check: (run: Run) => Promise<void>,
): Promise<void> {
  const held: Held = {
    env: ENV.map((name) => [name, getEnv(name)] as const),
    consoles: [],
  };
  const lines: string[] = [];
  const cancel = new AbortController();
  const clock = retryClock();
  try {
    const dir = isolateEnvironment(held);
    captureConsole(held, lines);
    const calls = serveModel(provider, answers, clock);
    const job = await queueReviewJob(dir, provider);
    await check(startReview(job, lines, cancel, clock, calls));
  } finally {
    await cleanUp(held, clock, cancel);
  }
}

function assertPosted(run: Run): void {
  assert.equal(run.error()?.message, undefined);
  assert.equal(getReviewByJobId("job-retry")?.status, "posted");
  assert.ok(
    run.github.posted.some((endpoint) => endpoint.endsWith("/pulls/1/reviews")),
    `no review was posted: ${run.github.posted.join(", ")}`,
  );
}

for (const provider of ["anthropic", "openai", "openrouter"] as const) {
  test(`${provider}: a 529 then a review posts the review after 2 calls`, async () => {
    await review(provider, [{ status: 529 }, "review"], async (run) => {
      await run.finish();
      assertPosted(run);
      assert.equal(run.calls(), 2);
    });
  });
}

for (const status of [429, 500, 502, 503, 504]) {
  test(`a ${status} answer is tried again`, async () => {
    await review("anthropic", [{ status }, "review"], async (run) => {
      await run.finish();
      assertPosted(run);
      assert.equal(run.calls(), 2);
    });
  });
}

test("a request that fails at the network level is tried again", async () => {
  await review("openai", ["network", "review"], async (run) => {
    await run.finish();
    assertPosted(run);
    assert.equal(run.calls(), 2);
  });
});

for (const [provider, expected] of [
  ["anthropic", anthropicError],
  ["openai", openAiError],
] as const) {
  test(`${provider}: three 503 answers fail the review as one did, after exactly 3 calls`, async () => {
    const busy = { status: 503 };
    // A fourth answer would succeed, so a fourth call would be seen.
    await review(provider, [busy, busy, busy, "review"], async (run) => {
      await run.finish();
      assert.equal(run.calls(), 3);
      assert.equal(
        run.error()?.message,
        expected("fake-model", 503, errorBody(busy)).message,
      );
      assert.equal(getReviewByJobId("job-retry")?.status, "failed");
    });
  });
}

test("without retry-after the waits are 2 s and then 8 s", async () => {
  const busy = { status: 503 };
  await review("anthropic", [busy, busy, "review"], async (run) => {
    for (const [call, wait] of [
      [1, 2_000],
      [2, 8_000],
    ] as const) {
      await run.reached(call);
      mock.timers.tick(wait - 1);
      await settle();
      assert.equal(
        run.calls(),
        call,
        `call ${call + 1} came before ${wait} ms`,
      );
      mock.timers.tick(1);
      await run.reached(call + 1);
    }
    await run.finish();
    assertPosted(run);
  });
});

for (const [retryAfter, wait] of [
  ["5", 5_000],
  ["600", 60_000],
] as const) {
  test(`a 429 with retry-after: ${retryAfter} waits ${wait / 1000} s`, async () => {
    await review(
      "anthropic",
      [{ status: 429, retryAfter }, "review"],
      async (run) => {
        await run.reached(1);
        mock.timers.tick(wait - 1);
        await settle();
        assert.equal(run.calls(), 1, `the second call came before ${wait} ms`);
        mock.timers.tick(1);
        await run.reached(2);
        await run.finish();
        assertPosted(run);
      },
    );
  });
}

test("each retry writes one log line with the status and the attempt number", async () => {
  await review(
    "anthropic",
    [{ status: 529 }, { status: 503 }, "review"],
    async (run) => {
      await run.finish();
      assertPosted(run);
      for (const status of ["529", "503"]) {
        const found = new Set(
          run.lines
            .filter(
              (line) =>
                line.includes(status) &&
                /attempt\D{0,4}[123]|[123]\s*(\/|of)\s*3/i.test(line),
            )
            // The same line may reach both the job log and the console.
            .map((line) => line.replace(/^\[[^\]]*\]\s*/, "")),
        );
        assert.equal(
          found.size,
          1,
          `lines for ${status}:\n${run.lines.join("\n")}`,
        );
      }
    },
  );
});

for (const status of [400, 401, 403, 404]) {
  test(`a ${status} answer is not tried again and fails with today's error`, async () => {
    await review("anthropic", [{ status }, "review"], async (run) => {
      await run.finish();
      assert.equal(run.calls(), 1);
      assert.equal(
        run.error()?.message,
        anthropicError("fake-model", status, errorBody({})).message,
      );
    });
  });
}

test("a 400 that names the schema is still tried once without it", async () => {
  await review(
    "anthropic",
    [{ status: 400, message: "output_config is not supported" }, "review"],
    async (run) => {
      await run.finish();
      assertPosted(run);
      assert.equal(run.calls(), 2);
    },
  );
});

test("a job cancelled during the wait ends at once, with no further call", async () => {
  await review(
    "anthropic",
    [{ status: 429, retryAfter: "60" }, "review"],
    async (run) => {
      await run.reached(1);
      assert.ok(!run.done(), "the review did not wait to try again");
      run.cancel.abort();
      // The mocked clock stands still: only the cancel can end the wait.
      for (let step = 0; step < 200 && !run.done(); step++) await settle(10);
      assert.ok(run.done(), "the cancelled job was still waiting");
      mock.timers.tick(60_000);
      await settle();
      assert.equal(run.calls(), 1);
      assert.equal(getReviewByJobId("job-retry")?.status, "canceled");
    },
  );
});
