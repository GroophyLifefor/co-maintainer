/** Pins what `writeInstructionsAndRules` returns, logs and leaves on disk for
 * every kind of instructions outcome, in the order builds follow each other. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  writeInstructionsAndRules,
  type InstructionsOutcome,
} from "./rules_build.ts";
import { withKnowledgeLock } from "../review/guides.ts";
import type { ReviewDocuments } from "../knowledge/guide.ts";
import { testSource } from "../testing/helpers.ts";
import { withLogSink } from "../util/log.ts";
import { mkdir, readTextFile, remove } from "../util/runtime.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";

const REPO = "acme/rules-outcomes";

const WRITTEN: InstructionsOutcome = {
  status: "written",
  markdown: "# Repository instructions\n\n- Use formatMoney(). [I1]\n",
  rules: [
    {
      id: "I1",
      text: "Use `formatMoney()`.",
      scope: "",
      sources: [{ path: "AGENTS.md", line: 31 }],
    },
  ],
  counts: { unsupportedSource: 2, unknownName: 0, overCap: 0 },
};
const EMPTY: InstructionsOutcome = {
  status: "empty",
  counts: { unsupportedSource: 1, unknownName: 2, overCap: 4 },
};
const SKIPPED: InstructionsOutcome = {
  status: "skipped",
  reason: "--include-codebase is off",
};

function documents(
  rules: { id: string; prs: number[]; text: string; overturns?: string[] }[],
): ReviewDocuments {
  return {
    guide: "# Guide\n",
    rules: rules.map((rule, index) => ({
      id: rule.id,
      file: "PR_REVIEW_GUIDE.md",
      text: rule.text,
      findings: [index + 1],
      pullRequests: rule.prs,
      ...(rule.overturns ? { overturns: rule.overturns } : {}),
    })),
    counts: [{ file: "PR_REVIEW_GUIDE.md", rules: 4, withIds: rules.length }],
  };
}

async function text(path: string): Promise<string | null> {
  try {
    return (await readTextFile(path)).replace(
      /("builtAt": ?)"[^"]+"/,
      '$1"<now>"',
    );
  } catch {
    return null;
  }
}

type Step = {
  name: string;
  instructions: InstructionsOutcome;
  documents?: ReviewDocuments;
  command?: "init" | "remake";
  lastIds?: { R: number; I: number };
};

const STEPS: Step[] = [
  { name: "sync with nothing to say", instructions: SKIPPED },
  { name: "init names the skip", instructions: SKIPPED, command: "init" },
  {
    name: "failed with nothing from before",
    instructions: { status: "failed" },
  },
  {
    name: "first written build",
    instructions: WRITTEN,
    documents: documents([
      { id: "R1", prs: [212], text: "Money · round down" },
      { id: "R2", prs: [101], text: "Old · gone" },
    ]),
  },
  {
    name: "a newer rule goes against an old one",
    instructions: WRITTEN,
    documents: documents([
      { id: "R3", prs: [340], text: "Money · round up", overturns: ["R1"] },
    ]),
    lastIds: { R: 9, I: 7 },
  },
  { name: "failed keeps", instructions: { status: "failed" } },
  { name: "unreadable keeps", instructions: { status: "unreadable" } },
  { name: "empty removes", instructions: EMPTY },
  { name: "written again", instructions: WRITTEN },
  { name: "skipped removes", instructions: SKIPPED },
];

async function run(dir: string, step: Step) {
  const log: string[] = [];
  const source = testSource({
    commits: [{ sha: "abc123" }],
    pullRequests: [
      { number: 212, mergedAt: "2026-01-20T08:00:00Z" },
      { number: 340, mergedAt: "2026-02-20T08:00:00Z" },
    ] as never,
  });
  const result = await withLogSink(
    (phase, message) => void log.push(`[${phase}] ${message}`),
    () =>
      withKnowledgeLock(REPO, () =>
        writeInstructionsAndRules({
          repo: REPO,
          command: step.command ?? "remake",
          documents: step.documents,
          signalCount: 5,
          instructions: step.instructions,
          source,
          ...(step.lastIds ? { lastIds: step.lastIds } : {}),
        }),
      ),
  );
  return {
    name: step.name,
    result,
    log,
    instructions: await text(`${dir}/INSTRUCTIONS.md`),
    rules: await text(`${dir}/RULES.json`),
  };
}

test("every outcome returns, logs and writes what is recorded", async () => {
  await withIsolatedHome(async (root) => {
    const dir = `${root}/repos/${REPO}`;
    await mkdir(dir, { recursive: true });
    const records = [];
    for (const step of STEPS) records.push(await run(dir, step));
    const expected = new URL(
      "./rules_build_outcomes.expected.json",
      import.meta.url,
    );
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(records)),
      JSON.parse(await readTextFile(fileURLToPath(expected))),
    );
  });
});

test("a failed INSTRUCTIONS.md write rejects and leaves RULES.json as it was", async () => {
  await withIsolatedHome(async (root) => {
    const dir = `${root}/repos/${REPO}`;
    await mkdir(dir, { recursive: true });
    await run(dir, { name: "before", instructions: WRITTEN });
    const before = await text(`${dir}/RULES.json`);
    await remove(`${dir}/INSTRUCTIONS.md`);
    await mkdir(`${dir}/INSTRUCTIONS.md/taken`, { recursive: true });
    await assert.rejects(
      run(dir, {
        name: "blocked",
        instructions: WRITTEN,
        lastIds: { R: 5, I: 5 },
      }),
    );
    assert.equal(await text(`${dir}/RULES.json`), before);
  });
});
