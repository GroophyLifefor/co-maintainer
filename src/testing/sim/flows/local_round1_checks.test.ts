/** The local flow's round 1 check list, pinned: every check's name, result,
 * detail and skip reason, in order. The runs are made up: one set where every
 * check passes and two where the runs left wrong values behind, each in fake
 * and live mode. Each run has its own values, so a check that reads another
 * run's value changes its result or detail. */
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
import { after, test } from "node:test";
import type { Sim } from "../flow.ts";
import {
  LOCAL_CHANGED,
  LOCAL_REPO,
  type ReviewRun,
  round1Checks,
} from "./local.ts";

const SKILL = "Skill guide of the sample repository.";
const CODEBASE = "Codebase guide of the sample repository.";
const HUMAN = [
  "co-maintainer review · sim/sample · feature/average → origin/main",
  "4 files · +13 −2",
  "codegraph disabled",
  "",
  "New (2)",
  "  • src/math.ts:10  [P1 · blocking]",
  "  • src/stats.ts:4  [P2 · non-blocking]",
  "",
  "Summary: 2 new · 0 open · 0 closed · 1 blocking",
].join("\n");
const MARKERS = [
  "return values.reduce(",
  "average([2, 4])",
  "add, average, clamp",
  'console.log("describing"',
];

const finding = (path: string, line: number, severity: string, body = "b") => ({
  path,
  lineFrom: line,
  lineTo: line,
  severity,
  blocking: severity === "P1",
  body,
});
const FINDINGS = [
  finding("src/math.ts", 10, "P1", "first"),
  finding("src/stats.ts", 4, "P2", "second"),
];

const prompt = (changed: string[], sent: string[], extra: string[]) =>
  [
    `WORKSPACE:\n${JSON.stringify({ changedFiles: changed })}`,
    "",
    "DIFF:",
    ...sent.flatMap((path) => [`FILE: ${path}`, "     1 +x"]),
    ...extra.map((line) => `     2 +${line}`),
  ].join("\n");

type Made = {
  system: string;
  user: string;
  answer: unknown[];
  stdout?: string;
  exitCode?: number;
  json?: Record<string, unknown>;
};

const good = (): Made => ({
  system: `${SKILL}\n${CODEBASE}`,
  user: prompt(LOCAL_CHANGED, LOCAL_CHANGED, MARKERS),
  answer: FINDINGS,
});

function passing(): Record<string, Made> {
  return {
    "round 1 human": { ...good(), stdout: HUMAN, exitCode: 1 },
    "round 1 json": { ...good(), json: { findings: FINDINGS } },
    "round 1 github": good(),
  };
}

/** Wrong in every check: nothing the product should print or send is there,
 * and each run's prompt names its own files. */
function failing(): Record<string, Made> {
  const bad = (name: string): Made => ({
    system: `system of ${name}`,
    user: prompt([`${name}-w.ts`], [`${name}-d.ts`], []),
    answer: [],
  });
  return {
    "round 1 human": {
      ...bad("h"),
      system: "no guides",
      stdout: "New (1)\n  • src/other.ts:1\n",
      exitCode: 3,
    },
    "round 1 json": {
      ...bad("j"),
      answer: [finding("src/math.ts", 10, "P1", "model")],
      json: { findings: [finding("src/math.ts", 11, "P2", "output")] },
    },
    "round 1 github": bad("g"),
  };
}

/** The guides are in the user prompt too. */
function repeated(): Record<string, Made> {
  const runs = passing();
  runs["round 1 human"]!.user += `\n${SKILL}\n${CODEBASE}`;
  return runs;
}

const root = mkdtempSync(join(tmpdir(), "local-round1-"));
after(() => rmSync(root, { recursive: true, force: true }));

function made(
  runs: Record<string, Made>,
  mode: "fake" | "live",
  guides = true,
): Sim {
  const reposDir = join(root, guides ? "guided" : "unguided");
  mkdirSync(join(reposDir, LOCAL_REPO), { recursive: true });
  if (guides) {
    writeFileSync(join(reposDir, LOCAL_REPO, "SKILL.md"), `${SKILL}\n`);
    writeFileSync(join(reposDir, LOCAL_REPO, "CODEBASE.md"), `${CODEBASE}\n`);
  }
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
              messages: [
                { role: "system", content: run.system },
                { role: "user", content: run.user },
              ],
            },
            response: {
              choices: [
                {
                  message: {
                    content: JSON.stringify({ findings: run.answer }),
                  },
                },
              ],
            },
          },
        ],
      } as unknown as ReviewRun,
    ]),
  );
  return {
    mode,
    paths: { reposDir },
    state: { local: { runs: all, checkouts: new Map() } },
  } as unknown as Sim;
}

const EXPECTED = new URL(
  "./local_round1_checks.expected.json",
  import.meta.url,
);

test("the local flow returns the same round 1 checks, in the same order", () => {
  const actual: Record<string, unknown> = {};
  for (const mode of ["fake", "live"] as const) {
    actual[`passing ${mode}`] = round1Checks(made(passing(), mode));
    actual[`failing ${mode}`] = round1Checks(made(failing(), mode));
    actual[`repeated ${mode}`] = round1Checks(made(repeated(), mode));
    actual[`no guides ${mode}`] = round1Checks(made(passing(), mode, false));
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});

test("a missing run or review request stops the round 1 checks", () => {
  for (const label of Object.keys(passing())) {
    const runs = passing();
    delete runs[label];
    assert.throws(() => round1Checks(made(runs, "fake")), {
      message: `no review run named "${label}"`,
    });
    const sim = made(passing(), "fake");
    (
      sim.state as { local: { runs: Map<string, { ai: unknown[] }> } }
    ).local.runs.get(label)!.ai = [];
    assert.throws(() => round1Checks(sim), {
      message: `"${label}" made no review request`,
    });
  }
});
