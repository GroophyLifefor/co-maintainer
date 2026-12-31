/** The local flow's carry-over check list, pinned: every check's name, result,
 * detail and skip reason, in order. The runs are made up: one set where every
 * check passes and one where every run left wrong values behind, each in fake
 * and live mode. Each run has its own values, so a check that reads another
 * run's value changes its result or detail. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import { carryChecks, LOCAL_CHANGED, type ReviewRun } from "./local.ts";

type Made = {
  prompt?: string;
  json?: Record<string, unknown>;
  stdout?: string;
  exitCode?: number;
  carry?: unknown;
  carryBefore?: unknown;
};

const finding = (id: string, path: string, lineFrom = 1, severity = "P2") => ({
  id,
  path,
  lineFrom,
  severity,
});

const record = (
  findings: unknown[],
  visiblePaths: string[] = LOCAL_CHANGED,
) => ({
  findings,
  files: LOCAL_CHANGED.map((path) => ({ path })),
  visiblePaths,
});

const diff = (paths: string[]) =>
  [
    "",
    "DIFF:",
    ...paths.flatMap((path) => [`FILE: ${path}`, "     1 +x"]),
  ].join("\n");

const verify = (...entries: [string, string][]) =>
  [
    "PREVIOUS FINDINGS (two jobs):",
    "VERIFY:",
    ...entries.map(
      ([hint, path], index) => `F${index + 1} · ${hint} · ${path}:4\nText\n`,
    ),
  ].join("\n");

const workspace = (changedFiles: string[]) =>
  `WORKSPACE:\n${JSON.stringify({ changedFiles })}`;

const unchanged = (paths: string[]) =>
  [
    "UNCHANGED SINCE LAST REVIEW (paths only):",
    ...paths.map((path) => `- ${path}`),
  ].join("\n");

const WARNING = {
  code: "carry_over_unavailable",
  message:
    "Could not read the local carry-over cache. Continuing without prior findings.",
};

function passing(): Record<string, Made> {
  const two = [
    finding("a", "src/math.ts", 10, "P1"),
    finding("b", "src/stats.ts", 4),
  ];
  return {
    "round 1 human": { carry: record(two), carryBefore: null },
    "round 1 json": {
      prompt: diff(LOCAL_CHANGED),
      json: { summary: { new: 2, open: 0, closed: 0, blocking: 1 } },
      carryBefore: record(two),
      carry: record([
        finding("c", "src/math.ts"),
        finding("d", "src/stats.ts"),
      ]),
    },
    "round 2 json": {
      prompt: [
        verify(
          ["file unchanged since the last review", "src/math.ts"],
          ["could not locate", "src/stats.ts"],
        ),
        workspace(["src/stats.ts"]),
        diff(["src/stats.ts"]),
        "",
        unchanged(["src/index.ts", "src/math.ts", "test/math.test.ts"]),
      ].join("\n"),
      json: {
        summary: { new: 0, open: 1, closed: 1, blocking: 1 },
        findings: [
          {
            path: "src/math.ts",
            state: "open",
            closeReason: null,
            lineFrom: 10,
            severity: "P1",
            blocking: true,
          },
          { path: "src/stats.ts", state: "closed", closeReason: null },
        ],
      },
      carry: record([finding("a", "src/math.ts")]),
    },
    "round 3 human": {
      prompt: [
        verify(["still present in changed code", "src/math.ts"]),
        diff(["src/math.ts"]),
      ].join("\n"),
      stdout:
        "Still open (1)\n  • src/math.ts:11\n\nSummary: 0 new · 1 open · 0 closed · 1 blocking",
      carry: record([finding("a", "src/math.ts", 11)]),
    },
    "round 3 json, unreadable carry": {
      prompt: diff(LOCAL_CHANGED),
      json: {
        ok: true,
        warnings: [WARNING],
        summary: { new: 1 },
        guide: { builtAt: "2026-01-01T00:00:00Z" },
      },
      exitCode: 1,
      carry: record([finding("e", "src/math.ts")]),
    },
    "round 4 json, after the rebuild": {
      prompt: diff(LOCAL_CHANGED),
      json: {
        summary: { new: 1, open: 0, closed: 0, blocking: 1 },
        guide: { builtAt: "2026-01-02T00:00:00Z" },
      },
      carryBefore: record([finding("e", "src/math.ts")]),
    },
    "round 5 human": {
      stdout:
        "Closed (1)\n  ✓ src/math.ts:11\n\nSummary: 0 new · 0 open · 1 closed · 0 blocking",
      exitCode: 0,
      carry: record([]),
    },
  };
}

function failing(): Record<string, Made> {
  const one = finding("a", "src/one.ts", 1);
  return {
    "round 1 human": {
      carry: { findings: [one, one], files: [], visiblePaths: ["v1"] },
      carryBefore: record([]),
    },
    "round 1 json": {
      prompt: `PREVIOUS FINDINGS UNCHANGED SINCE LAST REVIEW\n${diff(["j.ts"])}`,
      json: { summary: { new: 12 } },
      carryBefore: record([one]),
      carry: record([one]),
    },
    "round 2 json": {
      prompt: [
        verify(["two", "src/math.ts"]),
        workspace(["w2.ts"]),
        diff(["d2.ts"]),
        "",
        unchanged(["u2.ts"]),
      ].join("\n"),
      json: {
        summary: { new: 22 },
        findings: [{ path: "p2.ts", state: "open", closeReason: "r2" }],
      },
      carry: record([finding("b", "src/two.ts")], ["v2"]),
    },
    "round 3 human": {
      prompt: [verify(["three", "src/math.ts"]), diff(["d3.ts"])].join("\n"),
      stdout: "New (1)\n  • src/three.ts:3\n",
      carry: record([finding("c", "src/three.ts", 3)]),
    },
    "round 3 json, unreadable carry": {
      prompt: "PREVIOUS FINDINGS",
      json: {
        ok: false,
        warnings: ["w3"],
        summary: { new: 32 },
        guide: { builtAt: "2026-03-02T00:00:00Z" },
      },
      exitCode: 3,
      carry: record([]),
    },
    "round 4 json, after the rebuild": {
      prompt: "PREVIOUS FINDINGS",
      json: {
        summary: { new: 42 },
        guide: { builtAt: "2026-03-01T00:00:00Z" },
      },
      carryBefore: null,
    },
    "round 5 human": {
      stdout: "Still open (1)\n  • src/five.ts:5\n",
      exitCode: 5,
      carry: null,
    },
  };
}

function made(runs: Record<string, Made>, mode: "fake" | "live"): Sim {
  const all = new Map(
    Object.entries(runs).map(([label, run]) => [
      label,
      {
        label,
        cli: { stdout: run.stdout ?? "", exitCode: run.exitCode ?? 0 },
        json: run.json,
        ai: [
          {
            job: "review_local",
            request: {
              messages: [{ role: "user", content: run.prompt ?? "" }],
            },
          },
        ],
        carry: run.carry ?? null,
        carryBefore: run.carryBefore ?? null,
      } as unknown as ReviewRun,
    ]),
  );
  return {
    mode,
    state: { local: { runs: all, checkouts: new Map() } },
  } as unknown as Sim;
}

const EXPECTED = new URL("./local_carry_checks.expected.json", import.meta.url);

test("the local flow returns the same carry-over checks, in the same order", () => {
  const actual: Record<string, unknown> = {};
  for (const [scenario, runs] of Object.entries({ passing, failing })) {
    for (const mode of ["fake", "live"] as const) {
      actual[`${scenario} ${mode}`] = carryChecks(made(runs(), mode));
    }
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});

test("a missing review run stops the carry-over checks", () => {
  for (const label of Object.keys(passing())) {
    const runs = passing();
    delete runs[label];
    assert.throws(() => carryChecks(made(runs, "fake")), {
      message: `no review run named "${label}"`,
    });
  }
});
