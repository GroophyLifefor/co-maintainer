/** The extensions flow's check list, pinned: every check's name, result,
 * detail and skip reason, in order. The sim is made up: one run where every
 * check passes, one where every step left a wrong value behind and one where no
 * step left anything, each in fake and live mode. Each step has its own values,
 * so a check that reads another step's value changes its result or detail. */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { extensionsRoot } from "../../../extensions/run_folder.ts";
import type { Sim } from "../flow.ts";
import extensions from "./extensions.ts";

type Scenario = "passing" | "failing" | "empty";

const APP1 = "App review round 1";
const APP2 = "App review round 2";
const HOSTILE = "App review of a hostile and a crowded answer";
const FAILURES = "App review with failing extensions";
const PR = "pull request review with an extension";
const PLAIN = "local review without extensions";
const REGISTER = "extension register";
const LOCAL = "local review with an extension";
const DISABLED = "extensions turned off";
const ORDERING = "local review with ordered extensions";
const REMOTE = "remote review with an extension";

function database(path: string, ok: boolean, rows: boolean) {
  const db = new DatabaseSync(path);
  try {
    for (const table of [
      "reviews (id, job_id, cost, status, pr_number, round, created_at)",
      "extension_findings (key, state, review_id)",
      "extension_results (name, status, reason, attempts, review_id)",
    ]) {
      db.exec(`CREATE TABLE ${table}`);
    }
    if (!rows) return;
    const review = db.prepare(
      "INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    review.run("r1", "j1", ok ? 0.75 : 9, "done", 11, 1, 1);
    review.run("r2", "j2", 3, "done", 11, 2, 2);
    review.run("r3", "j3", 4, "done", 13, 1, 3);
    const finding = db.prepare(
      "INSERT INTO extension_findings VALUES (?, ?, ?)",
    );
    finding.run("k-off", ok ? "open" : "closed", "r2");
    finding.run("k-diff", ok ? "closed" : "open", "r2");
    const result = db.prepare(
      "INSERT INTO extension_results VALUES (?, ?, ?, ?, ?)",
    );
    for (const [name, status, reason, attempts] of [
      ["crash", "failed", "exited with code 3", 1],
      ["garbled", "failed", "it does not match the schema", 1],
      ["slow", "failed", ok ? "timed out after 1s" : "other", 1],
      ["detached", "ok", null, 1],
      ["retrying", "ok", null, ok ? 2 : 1],
    ] as const) {
      result.run(name, status, reason, attempts, "r3");
    }
  } finally {
    db.close();
  }
}

/** The script's log: one line per run, in the order the steps made them. */
function log(sim: Sim, root: string, ok: boolean): string {
  const path = join(sim.world.root, "ext", "log.jsonl");
  const line = (mode: string, extra: Record<string, unknown> = {}) => ({
    mode,
    argv: [
      `${root}/run/details.json`,
      "",
      `${root}/run/diff.patch`,
      mode,
      path,
    ],
    env: ok ? { PWD: "/w" } : { PWD: "/w", LEAK: "token-0123456789abcdef" },
    cwd: `/cwd-${mode}`,
    details: {},
    files: {},
    started: [],
    finished: [],
    review: null,
    ...extra,
  });
  const local = line("blocking", {
    details: {
      schemaVersion: 1,
      reviewType: ok ? "local" : "pr",
      repo: "sim/sample",
      prNumber: null,
      branch: "feature/average",
      workdir: "/cwd-blocking",
      diffPath: "/r/diff.patch",
      reviewResultPath: "/r/cm-review.json",
    },
    files: { "diff.patch": "diff --git a/src/math.ts" },
    review: {},
  });
  const pr = line("pr", {
    details: {
      prNumber: ok ? 7 : 8,
      reviewType: "pr",
      headSha: "a".repeat(40),
    },
  });
  const low = line("order-low", {
    started: ok ? ["high", "low"] : ["low", "high"],
  });
  const after = line("order-after", {
    argv: [
      `${root}/run/details.json`,
      `${root}/run/cm-review.json`,
      `${root}/run/diff.patch`,
      "order-after",
      path,
    ],
    finished: ok ? ["low"] : [],
    review: ok ? {} : null,
  });
  const remote = line("remote", {
    details: { reviewType: "remote", workdir: ok ? "" : "/client" },
  });
  const never = ok ? [] : [line("never-after-skip"), line("never-after-fail")];
  return [local, pr, line("app"), low, after, ...never, remote]
    .map((record) => JSON.stringify(record))
    .join("\n");
}

/** Where each step's script runs start in the log above. */
function logAt(ok: boolean): [string, number][] {
  const end = ok ? 5 : 7;
  return [
    [PLAIN, 0],
    [REGISTER, 0],
    [LOCAL, 0],
    [DISABLED, 1],
    [PR, 1],
    [APP1, 2],
    [APP2, 3],
    [HOSTILE, 3],
    [FAILURES, 3],
    [ORDERING, 3],
    [REMOTE, end],
  ];
}

function posted(ok: boolean) {
  const review = (step: string, body: unknown) => ({
    step,
    method: "POST",
    path: "/repos/sim/sample/pulls/1/reviews",
    body,
  });
  const many = Array.from({ length: ok ? 50 : 51 }, () => ({
    path: "src/math.ts",
    line: 10,
    body: "extension: many",
  }));
  return [
    review(APP1, {
      event: ok ? "REQUEST_CHANGES" : "COMMENT",
      comments: [
        {
          path: "src/math.ts",
          line: ok ? 10 : 11,
          body: "[P1 · blocking] · extension: app-probe x",
        },
      ],
      body: [
        "- [P2 · non-blocking] · extension: app-probe: Extension finding off the diff (README.md)",
        "#### Extensions",
        "<details><summary>app-probe</summary>",
        "- Extensions: [app-probe]",
        "- Requested changes: [app-probe]",
      ].join("\n"),
    }),
    review(APP2, {
      event: ok ? "COMMENT" : "REQUEST_CHANGES",
      comments: [],
      body: ok
        ? "Extension finding off the diff (README.md) (still open)"
        : "nothing",
    }),
    review(HOSTILE, {
      event: "COMMENT",
      comments: many,
      body: ok
        ? "<details><summary>Metadata</summary></details>\n#### Extensions\n- and 90 more, see the dashboard"
        : "<details><summary>Metadata</summary>\nUse ``` fences",
    }),
    review(FAILURES, {
      event: "COMMENT",
      comments: [],
      body: (ok ? ["crash", "garbled", "slow"] : ["crash"])
        .map(
          (name) =>
            `${name} extension failed, you can see details in dashboard`,
        )
        .join("\n"),
    }),
  ];
}

/** What the steps kept for the checks to read. */
function kept(sim: Sim, ok: boolean) {
  const script = join(sim.world.root, "ext", "probe.mjs");
  const path = join(sim.world.root, "ext", "log.jsonl");
  const command = `${process.execPath} ${script} {{details_path}} {{review_result_path}} {{diff_path}} blocking ${path}`;
  const local = (json: unknown, exitCode: number) => ({
    json,
    cli: { exitCode },
  });
  const finding = {
    extensionId: "remote-probe",
    title: "Remote extension note",
  };
  return {
    local: new Map<string, unknown>([
      [
        PLAIN,
        local(
          {
            extensions: ok ? [] : ["x"],
            findings: [{ extensionId: null }],
            usage: {},
          },
          0,
        ),
      ],
      [
        LOCAL,
        local(
          {
            findings: [{ extensionId: "probe", blocking: ok, key: "k-local" }],
            extensions: [{ verdict: "request_changes" }],
            usage: {
              extensionsCostUsd: 0.25,
              costUsd: ok ? 1.25 : 2,
              reviewCostUsd: 1,
            },
          },
          ok ? 1 : 0,
        ),
      ],
      [DISABLED, local({ extensions: ok ? [] : ["y"] }, 0)],
      [
        ORDERING,
        local(
          {
            extensions: [
              { id: "after-skipper", status: "skipped" },
              { id: "after-failer", status: ok ? "skipped" : "ok" },
              { id: "loner", status: "ok" },
            ],
          },
          0,
        ),
      ],
    ]),
    logAt: new Map(logAt(ok)),
    cli: new Map<string, unknown>([
      [REGISTER, { exitCode: ok ? 0 : 1, stdout: "", stderr: "" }],
      [
        DISABLED,
        {
          exitCode: 2,
          stdout: "",
          stderr: ok ? "CM_EXTENSIONS_DISABLED=1" : "no",
        },
      ],
      [
        PR,
        {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            findings: [
              {
                extensionId: "pr-probe",
                title: ok ? "PR extension note" : "other",
              },
            ],
          }),
        },
      ],
    ]),
    pulls: new Map<string, unknown>([
      [PR, { number: 7 }],
      [APP1, { number: 11 }],
      [HOSTILE, { number: 12 }],
      [FAILURES, { number: 13 }],
    ]),
    ms: new Map([[FAILURES, ok ? 1000 : 20_000]]),
    plainLeftNoFolder: ok,
    saved: [`probe ${command}`],
    remote: {
      exitCode: ok ? 0 : 2,
      json: { findings: ok ? [finding] : [] },
    },
    remoteSubmit: { extensions: [], extensionCommand: "x", other: 1 },
  };
}

function made(dir: string, scenario: Scenario, mode: "fake" | "live"): Sim {
  const ok = scenario === "passing";
  const filled = scenario !== "empty";
  const appDb = join(dir, "app.db");
  database(appDb, ok, filled);
  const call = (method: string, path: string) => ({
    method,
    url: `https://api.github.com${path}`,
  });
  const reads = [
    call("GET", "/repos/sim/sample/pulls/7"),
    call("GET", "/repos/sim/sample/pulls/7/files"),
    ...(ok ? [] : [call("GET", "/repos/sim/sample/pulls/7")]),
  ];
  const sim = {
    mode,
    state: {},
    paths: { appDb },
    world: {
      root: dir,
      secretValues: () => [{ value: "token-0123456789abcdef" }],
    },
    trace: {
      completions: filled
        ? [
            { step: APP1, cost: 0.5 },
            { step: APP2, cost: 7 },
          ]
        : [],
    },
    cliRuns: filled
      ? [
          { step: PR, github: () => reads },
          { step: LOCAL, github: () => reads },
        ]
      : [],
    github: { writes: filled ? posted(ok) : [] },
  } as unknown as Sim;
  if (filled) {
    sim.state.extensions = kept(sim, ok);
    mkdirSync(join(dir, "ext"));
    writeFileSync(
      join(dir, "ext", "log.jsonl"),
      log(sim, extensionsRoot(), ok),
    );
    if (!ok) {
      mkdirSync(join(extensionsRoot(), "left-behind"), { recursive: true });
      writeFileSync(join(dir, "ext", "log.jsonl.evil"), "ran");
    }
  }
  return sim;
}

/** A detail without what differs between machines. On Windows a path has
 * backslashes, doubled where the detail quotes it as JSON. */
function portable(detail: string, dir: string): string {
  return detail
    .replaceAll("\\\\", "\\")
    .replaceAll(dir, "<root>")
    .replaceAll(process.execPath, "<node>")
    .replaceAll("\\", "/");
}

const EXPECTED = new URL("./extensions_checks.expected.json", import.meta.url);

test("the extensions flow returns the same checks, in the same order", async () => {
  const before = process.env.CM_CONFIG_PATH;
  const actual: Record<string, unknown> = {};
  try {
    for (const scenario of ["passing", "failing", "empty"] as const) {
      for (const mode of ["fake", "live"] as const) {
        const dir = mkdtempSync(join(tmpdir(), "cm-ext-checks-"));
        try {
          process.env.CM_CONFIG_PATH = join(dir, "config.json");
          const results = await extensions.checks!(made(dir, scenario, mode));
          actual[`${scenario} ${mode}`] = JSON.parse(
            JSON.stringify(results),
            (_, value) =>
              typeof value === "string" ? portable(value, dir) : value,
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  } finally {
    if (before === undefined) delete process.env.CM_CONFIG_PATH;
    else process.env.CM_CONFIG_PATH = before;
  }
  assert.deepEqual(actual, JSON.parse(readFileSync(EXPECTED, "utf8")));
});
