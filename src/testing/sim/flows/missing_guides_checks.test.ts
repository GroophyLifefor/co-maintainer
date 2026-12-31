/** The missing guides flow's check list, pinned: every check's name, result
 * and detail, in order. The runs are made up: one set where every check
 * passes, one where runs left wrong values behind, and one with next to no
 * runs. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import flow from "./missing_guides.ts";

type Made = {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  json?: Record<string, unknown>;
  completions?: unknown[];
  ai?: unknown[];
  github?: { method: string; url: string }[];
};

type World = {
  cases: { id: string; format: string; hint: string; run: Made }[];
  remote: Record<string, Made>;
  pullRuns: number;
  calls: {
    step: string;
    method: string;
    path: string;
    status: number;
    code?: string;
  }[];
  jobs: { step: string }[];
  completions: unknown[];
  ai: unknown[];
  writes: { path: string }[];
};

const MESSAGE = "Review guides are missing for sim/unguided";
const LOCAL_HINT = "co-maintainer init sim/unguided";
const PLAIN = `${MESSAGE}.\nHint: ${LOCAL_HINT}\n`;
const HANDSHAKE = "/api/remote/handshake";
const REVIEWS = "/api/remote/reviews";

const errorLine = (code: string, message: string, hint: string) =>
  `${JSON.stringify({ ok: false, error: { code, message, hint } })}\n`;

function cases(): World["cases"] {
  return [
    ["local", LOCAL_HINT],
    ["pull request", LOCAL_HINT],
    ["remote", "server hint"],
    ["push", "server hint"],
  ].flatMap(([mode, hint]) =>
    ["human", "json", "github"].map((format) => ({
      id: `${mode} ${format}`,
      format,
      hint,
      run: {
        exitCode: 2,
        stdout:
          format === "json" ? errorLine("not_initialized", MESSAGE, hint) : "",
        stderr:
          format === "json"
            ? ""
            : `${mode === "local" ? "" : "log line\n[error] "}${MESSAGE}.\nHint: ${hint}\n`,
        github: [{ method: "GET", url: "/repos" }],
      } as Made,
    })),
  );
}

function passing(): World {
  const unknown = {
    code: "repo_unavailable",
    message: "The server does not have sim/nowhere available for review.",
    hint: "Ask the owner.",
  };
  return {
    cases: cases(),
    remote: {
      unknown: { exitCode: 2, json: { ok: false, error: unknown } },
      "remote json": {
        stdout: errorLine("not_initialized", MESSAGE, "server hint"),
      },
      skipped: {
        exitCode: 0,
        stdout: "The commit got a skipped check run.\n",
        github: [{ method: "POST", url: "/repos/sim/covered/check-runs" }],
      },
      "hostile human": {
        exitCode: 2,
        stderr: "[error] ]52;c;aGk=bad[2Jgateway\n",
      },
      "hostile json": {
        exitCode: 2,
        json: {
          error: {
            code: "remote_handshake_failed",
            // punctuation: code, an ANSI control sequence uses semicolons as separators
            message: "]52;c;aGk=bad[2Jgateway",
          },
        },
      },
    },
    pullRuns: 3,
    calls: [
      ...[1, 2, 3].flatMap(() => [
        {
          step: "remote review",
          method: "POST",
          path: HANDSHAKE,
          status: 409,
          code: "not_initialized",
        },
        { step: "push review", method: "POST", path: HANDSHAKE, status: 200 },
        {
          step: "push review",
          method: "POST",
          path: REVIEWS,
          status: 409,
          code: "not_initialized",
        },
      ]),
      {
        step: "remote review of an unknown repository",
        method: "POST",
        path: HANDSHAKE,
        status: 404,
        code: "repo_unavailable",
      },
      {
        step: "push review the App covers",
        method: "POST",
        path: REVIEWS,
        status: 409,
        code: "not_initialized_skipped",
      },
    ],
    jobs: [{ step: "push review the App covers" }],
    completions: [],
    ai: [],
    writes: [{ path: "/repos/sim/covered/check-runs" }],
  };
}

function failing(): World {
  const world = passing();
  const run = (id: string) => world.cases.find((c) => c.id === id)!.run;
  run("local human").exitCode = 1;
  run("local json").stdout = errorLine("not_initialized", "other", LOCAL_HINT);
  run("local github").stderr = `[error] ${PLAIN}`;
  run("pull request human").stderr = `${MESSAGE}\n`;
  run("pull request json").stdout = errorLine("other", MESSAGE, LOCAL_HINT);
  run("pull request github").stdout = "noise\n";
  run("remote human").completions = [{}];
  run("remote json").ai = [{}];
  run("remote github").github = [{ method: "POST", url: "/comments" }];
  world.remote = {
    unknown: {
      exitCode: 1,
      json: { error: { code: "not_initialized", message: "m", hint: "init" } },
    },
    "remote json": {
      stdout: errorLine("not_initialized", "m", "server hint"),
    },
    skipped: {
      exitCode: 4,
      stdout: " nothing skipped \n",
      github: [{ method: "POST", url: "/comments" }],
    },
    "hostile human": { exitCode: 2, stderr: "[error] \u001bbad\n" },
    "hostile json": { exitCode: 3, json: {} },
  };
  world.pullRuns = 2;
  world.calls = world.calls.map((call, index) => ({
    ...call,
    status: 500 + index,
    code: `code_${index}`,
  }));
  world.jobs = [{ step: "remote review" }, { step: "local review" }];
  world.completions = [{}];
  world.ai = [{}, {}];
  world.writes = [{ path: "/a" }, { path: "/a" }, { path: "/b" }];
  return world;
}

function bare(): World {
  return {
    cases: [],
    remote: { "remote json": {} },
    pullRuns: 0,
    calls: [],
    jobs: [],
    completions: [],
    ai: [],
    writes: [],
  };
}

function made(world: World): Sim {
  const run = (value: Made) => ({
    exitCode: value.exitCode ?? 0,
    stdout: value.stdout ?? "",
    stderr: value.stderr ?? "",
    json: value.json,
    completions: () => value.completions ?? [],
    ai: () => value.ai ?? [],
    github: () => value.github ?? [],
  });
  return {
    state: {
      missingGuides: {
        cases: world.cases.map((c) => ({ ...c, run: run(c.run) })),
        remote: new Map(
          Object.entries(world.remote).map(([id, r]) => [id, run(r)]),
        ),
      },
    },
    cliRuns: Array.from({ length: world.pullRuns }, () => ({
      step: "pull request review",
    })),
    trace: {
      remote: world.calls.map((call) => ({
        step: call.step,
        method: call.method,
        url: `https://remote.test${call.path}`,
        status: call.status,
        response: call.code ? { error: { code: call.code } } : null,
      })),
      jobs: world.jobs,
      completions: world.completions,
      ai: world.ai,
    },
    github: { writes: world.writes },
  } as unknown as Sim;
}

const EXPECTED = new URL(
  "./missing_guides_checks.expected.json",
  import.meta.url,
);

test("the missing guides flow returns the same checks, in the same order", () => {
  const actual: Record<string, unknown> = {};
  for (const [name, world] of Object.entries({ passing, failing, bare })) {
    actual[name] = flow.checks!(made(world()));
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});

test("a missing remote json run stops the checks", () => {
  const world = passing();
  delete world.remote["remote json"];
  assert.throws(() => flow.checks!(made(world)), TypeError);
});
