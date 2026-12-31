/** The review-checks flow's check list, pinned: every check's name, result,
 * detail and skip reason, in order. The runs are made up: one set that gets
 * the scripted scores, one where every review left a wrong value, and one
 * where there are no runs at all. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import flow from "./review_checks.ts";
import {
  CLEAN,
  PAIRS,
  type Pair,
  resolveSpan,
  treeOf,
} from "./review_checks_repo.ts";

const BLOCK = `\n\nCUSTOM REVIEW INSTRUCTIONS:\n${readFileSync(
  new URL("../../../../benchmark/core_v3/checks.md", import.meta.url),
  "utf8",
).trim()}`;

type Arm = "baseline" | "checks";

const finding = (path: string, line: number, severity: string, tag = "") => ({
  path,
  lineFrom: line,
  lineTo: line,
  severity,
  title: "A finding",
  body: tag ? `[${tag}] found` : "found",
});

/** A finding on the seeded lines of a pair. */
function seeded(pair: Pair, severity: string, tag = "") {
  const at = resolveSpan(treeOf(pair.seeded), pair.spans[0]!);
  return finding(at.path, at.from, severity, tag);
}

/** A finding far from any seeded line. */
const noise = (severity: string, tag = "") =>
  finding("src/nowhere.ts", 1, severity, tag);

/** What the checks arm finds, so that the scores are the expected ones. */
function scriptedFindings(name: string, pair?: Pair) {
  const script: Record<string, () => unknown[]> = {
    "c1-seeded": () => [seeded(pair!, "P1", "C1")],
    "c2-fixed": () => [noise("P2", "C2")],
    "c3-seeded": () => [seeded(pair!, "P2", "C3"), noise("P2")],
    "c4-seeded": () => [seeded(pair!, "P1")],
    "c5-seeded": () => [seeded(pair!, "P3", "C5")],
    "c5-fixed": () => [noise("P2")],
    "c6-seeded": () => [seeded(pair!, "P2", "C6")],
    "c6-fixed": () => [noise("P3", "C6")],
    "c7-seeded": () => [seeded(pair!, "P3", "C7")],
    "clean-duration": () => [noise("P2", "C3")],
    "clean-invoice-order": () => [noise("P3")],
  };
  return script[name]?.() ?? [];
}

const completion = (system: string, firstUser: string) => ({
  job: "review_local",
  system,
  firstUser,
  tokensIn: 10,
  tokensOut: 5,
  cost: 0.001,
  ok: true,
});

function run(
  exitCode: number,
  completions: ReturnType<typeof completion>[],
  request: unknown,
  findings: unknown[],
) {
  return {
    cli: { exitCode, stdout: "", stderr: "" },
    completions,
    ai: request ? [{ job: "review_local", request }] : [],
    json: { findings },
  };
}

const ENTRIES = [
  ...PAIRS.flatMap((pair) => [
    { name: pair.seeded.name, pair, isSeeded: true },
    { name: pair.fixed.name, pair, isSeeded: false },
  ]),
  ...CLEAN.map((change) => ({
    name: change.name,
    pair: undefined,
    isSeeded: false,
  })),
];

function passing() {
  const runs = new Map<string, unknown>();
  for (const { name, pair, isSeeded } of ENTRIES) {
    for (const arm of ["baseline", "checks"] as Arm[]) {
      const system = arm === "checks" ? `review${BLOCK}` : "review";
      const found =
        arm === "checks"
          ? scriptedFindings(name, pair)
          : isSeeded
            ? [seeded(pair!, name === "c7-seeded" ? "P3" : "P2")]
            : [];
      runs.set(
        `review ${name}, ${arm}`,
        run(
          found.length ? 1 : 0,
          [completion(system, name)],
          { system, user: name },
          found,
        ),
      );
    }
  }
  return runs;
}

/** Each pair of arms goes wrong in one of four ways, in turn. */
function failing() {
  const runs = new Map<string, unknown>();
  ENTRIES.forEach(({ name }, index) => {
    for (const arm of ["baseline", "checks"] as Arm[]) {
      const system = arm === "checks" ? "review" : "REVIEW CHECKS";
      const variants = [
        // no review call and no request
        run(2, [], undefined, []),
        // the two arms send different requests
        run(3, [completion(system, name)], { arm }, [noise("P2")]),
        // the same request, but another first user message
        run(0, [completion(system, `${arm} ${name}`)], {}, [
          noise("P2"),
          noise("P2"),
        ]),
        // two system prompts in one review
        run(
          1,
          [completion(system, name), completion(`${system} later`, name)],
          {},
          [],
        ),
      ];
      runs.set(`review ${name}, ${arm}`, variants[index % variants.length]);
    }
  });
  return runs;
}

const made = (
  runs: Map<string, unknown>,
  mode: "fake" | "live",
  writes: unknown[],
) =>
  ({
    mode,
    state: { reviewChecks: { runs } },
    github: { writes },
  }) as unknown as Sim;

const EXPECTED = new URL(
  "./review_checks_checks.expected.json",
  import.meta.url,
);

test("the review-checks flow returns the same checks, in the same order", () => {
  const worlds = {
    passing: [passing(), []],
    failing: [failing(), [{}]],
    bare: [new Map(), []],
  } as const;
  const actual: Record<string, unknown> = {};
  for (const [name, [runs, writes]] of Object.entries(worlds)) {
    for (const mode of ["fake", "live"] as const) {
      actual[`${name} ${mode}`] = flow.checks!(made(runs, mode, [...writes]));
    }
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});
