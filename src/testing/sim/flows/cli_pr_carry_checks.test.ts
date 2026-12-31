/** The cli-pr-carry flow's check list, pinned: every check's name, result,
 * detail and skip reason, in order. The sim is made up, with a different run,
 * prompt, head and stored row for every step, so a check that reads another
 * step's value changes its result or detail. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import carry from "./cli_pr_carry.ts";

type Row = [
  name: string,
  ok: boolean | undefined,
  detail: string,
  skipped?: string,
];

const FAKE: Row[] = [
  [
    "run 1 of a pull request calls both findings new and exits 1 on the blocking one",
    false,
    "exit 2",
  ],
  [
    "run 2 prints one closed and one still open finding and nothing as new",
    false,
    "no summary",
  ],
  ["run 2 exits 1 because the blocking finding is still open", false, "exit 0"],
  [
    "run 2 in JSON has one closed, one open and no new finding, and exits 1",
    false,
    "5 new · 6 open · 7 closed · 1 blocking · src/file5.ts state5",
  ],
  ["run 2 in JSON is one document with no warning", false, "ok true"],
  [
    "run 1 in JSON has two new findings and no open or closed one",
    false,
    "4 new · 5 open · 6 closed · 0 blocking",
  ],
  [
    "run 2 with --output=github annotates the open finding, not the closed one, and counts both",
    false,
    "**Summary:** of the job",
  ],
  [
    "run 1 sends no carry-over section and both changed files",
    false,
    "src/file2.ts",
  ],
  [
    "run 2 sends the carry section with both earlier findings, each with its text",
    false,
    "1 entries: F1 src/file3.ts:4",
  ],
  [
    "run 2 sends only the changed file as diff and lists the other as unchanged",
    false,
    "diff: src/file3.ts · unchanged: src/same3.ts",
  ],
  [
    "run 2 asks about a file that did not change with the hint that says so",
    false,
    "src/file3.ts: hint 3",
  ],
  [
    "run 2 is one more AI call with the same system prompt",
    false,
    "the guides did not change",
  ],
  [
    "run 2 sends the same system prompt as run 1",
    false,
    "the guides did not change",
  ],
  [
    "four runs: run 1 has two new findings",
    false,
    "8 new · 9 open · 10 closed · 0 blocking",
  ],
  [
    "four runs: the same head again keeps both findings open and exits 1",
    false,
    "9 new · 10 open · 11 closed · 1 blocking",
  ],
  [
    "four runs: the same head again sends the model no file, only the earlier findings",
    false,
    "diff: 1 files · unchanged: src/same9.ts",
  ],
  [
    "four runs: a fix for divide closes it and leaves the percent helper open, exit 0",
    false,
    "src/file10.ts state10 · exit 1",
  ],
  [
    "four runs: the fixed file is judged with its diff, not as unchanged, even after a run that skipped it",
    false,
    "src/file10.ts: hint 10",
  ],
  [
    "four runs: a fix for the percent helper closes it, nothing is left open, exit 0",
    false,
    "src/file11.ts state11 · exit 2",
  ],
  [
    "four runs: run 4 asks only about the finding still open",
    false,
    "src/file11.ts",
  ],
  [
    "the stored run is one row in the local-review cache, keyed by repository and pull request number",
    false,
    'namespace local-review, key "sim/sample\\u0000pull-request\\u00004"',
  ],
  [
    "the stored run holds the findings, the files, the seen paths, the guide time and the head",
    false,
    "head head8xx, 1 findings, 8 files, guide 2026-01-01T00:00:08Z",
  ],
  [
    "the stored run holds the files, the seen paths, the guide time and the head",
    false,
    "head head8xx, 8 files, guide 2026-01-01T00:00:08Z",
  ],
  [
    "the same head again keeps both findings, the head and every seen path",
    false,
    "visible after a run that sent no file: seen9",
  ],
  [
    "the same head again keeps the head and every seen path",
    false,
    "visible after a run that sent no file: seen9",
  ],
  [
    "a fix moves the stored head, drops the closed finding and still counts both files as seen",
    false,
    "findings found10, visible seen10",
  ],
  [
    "a fix moves the stored head and still counts both files as seen",
    false,
    "head head10x, visible seen10",
  ],
  [
    "when everything is closed the stored run has no finding",
    false,
    "1 findings",
  ],
  [
    "when everything is closed the stored run has the new head",
    true,
    "head head11x",
  ],
  [
    "--fresh sends no carry section and every changed file, and lists none as unchanged",
    false,
    "diff: src/file13.ts",
  ],
  [
    "--fresh calls what the model finds new and keeps nothing open or closed",
    false,
    "13 new · 14 open · 15 closed · 1 blocking · exit 1",
  ],
  [
    "--fresh stores this run: its one finding, under new ids, and the new head",
    true,
    "1 finding",
  ],
  ["--fresh stores this run under new ids and the new head", true, "1 finding"],
  ["--fresh does not ask GitHub to compare the heads", true, "no compare call"],
  [
    "a guide rebuilt since the last run sends no carry section and every changed file",
    false,
    "diff: src/file16.ts",
  ],
  [
    "a guide rebuilt since the last run judges the pull request as a first review",
    false,
    "16 new · 17 open · 18 closed · 0 blocking · src/file16.ts state16",
  ],
  [
    "a guide rebuilt since the last run stores the new guide time and new ids",
    true,
    "2026-01-01T00:00:14Z then 2026-01-01T00:00:16Z",
  ],
  [
    "a guide rebuilt since the last run does not ask GitHub to compare the heads",
    true,
    "no compare call",
  ],
  [
    "a force-push sends no carry section and says why the run started fresh",
    false,
    "starting fresh, run 18",
  ],
  [
    "a force-push judges the rewritten branch as a first review",
    false,
    "18 new · 19 open · 20 closed · 0 blocking · src/file18.ts state18",
  ],
  [
    "a force-push asks GitHub to compare the last reviewed head with the new one, once",
    false,
    "one compare call",
  ],
  ["a force-push stores the rewritten head", false, "head head18x"],
  [
    "an ordinary push keeps the carry-over and does not say it started fresh",
    false,
    "4 runs after a push, each asked GitHub to compare",
  ],
  [
    "a first run and a same-head run do not ask GitHub to compare the heads",
    true,
    "no compare call",
  ],
  [
    "a local review of the same repository does not see the pull request runs",
    false,
    "40 new · 41 open · 42 closed · 0 blocking · carry section false",
  ],
  [
    "a local review keeps its own row and leaves every pull request row as it was",
    true,
    "1 local row, 1 pull request rows unchanged",
  ],
  [
    "clear --include-cache removes the stored pull request runs and the local one",
    false,
    "9 rows before, 0 after",
  ],
  [
    "nothing is written to GitHub in any run",
    true,
    "21 reviews, 21 GitHub calls, 0 not reads, 0 writes recorded",
  ],
  [
    "a pull request review reaches GitHub only through gh",
    true,
    "every call of the first pull request's runs went through gh",
  ],
  [
    "the exit code is 1 exactly when a blocking finding is still standing",
    false,
    "printed blocking count and exit code agree in every run",
  ],
  [
    "every review ran to the end",
    false,
    "0 1 2 0 1 2 0 1 2 0 1 2 0 1 2 0 1 2 0 1 2",
  ],
];

/** One made-up CLI run of a step. `at` sets everything the checks read. */
function cliRun(step: string, at: number) {
  const path = `src/file${at}.ts`;
  const prompt = `PROMPT ${at}\nDIFF:\nFILE: ${path}\n1 +line\nUNCHANGED SINCE LAST REVIEW\n- src/same${at}.ts\nVERIFY:\nF1 · hint ${at} · ${path}:${at + 1}`;
  return {
    args: ["review", "owner/repo", String((at % 7) + 1)],
    step,
    exitCode: at % 3,
    stdout: JSON.stringify({
      ok: true,
      findings: [{ path, state: `state${at}` }],
      summary: { new: at, open: at + 1, closed: at + 2, blocking: at % 2 },
    }),
    stderr: `starting fresh, run ${at}`,
    completions: () => [
      { job: "review_pull_request", firstUser: prompt, system: `s${at}` },
      { job: "review_local", firstUser: prompt, system: `s${at}` },
    ],
    ai: () => [],
    github: () => [
      { method: "GET", url: `https://api.test/call${at}`, via: "gh" },
    ],
  };
}

async function rows(mode: "fake" | "live"): Promise<Row[]> {
  const names = ["human", "json", "github", "four", "fresh", "guide", "force"];
  const pulls = Object.fromEntries(
    names.map((name, at) => [name, { number: at + 1, headSha: `tip-${name}` }]),
  );
  const steps = carry.steps.map((step) => step.name);
  const stored = Object.fromEntries(
    steps.map((step, at) => [
      step,
      {
        headSha: `head${at}xxxxxx`,
        files: Array.from({ length: at }, () => ({ path: "a" })),
        visiblePaths: [`seen${at}`],
        findings: [{ id: `id${at}`, path: `found${at}` }],
        guideBuiltAt: `2026-01-01T00:00:${String(at).padStart(2, "0")}Z`,
      },
    ]),
  );
  const sim = {
    mode,
    state: {
      pulls,
      stored,
      heads: Object.fromEntries(
        steps.map((step, at) => [step, `head${at}xxxxxx`]),
      ),
      githubSummary: "**Summary:** of the job",
      localRun: cliRun("local", 40),
      localBefore: { row: "value" },
      afterLocal: [{ key: "row", value: "value" }],
      rowsBeforeClear: 9,
    },
    cliRuns: steps.map(cliRun),
    paths: { cacheDb: "/nowhere" },
    github: { writes: [], reviews: [] },
  };
  const results = await carry.checks!(sim as unknown as Sim);
  return results.map((result) => {
    const row: Row = [result.name, result.ok, result.detail ?? ""];
    if (result.skipped) row.push(result.skipped);
    return row;
  });
}

/** Every check that rests on the scripted answers, skipped by a live run. */
const LIVE_SKIPPED = new Set<string>([
  "run 1 of a pull request calls both findings new and exits 1 on the blocking one",
  "run 2 prints one closed and one still open finding and nothing as new",
  "run 2 exits 1 because the blocking finding is still open",
  "run 2 in JSON has one closed, one open and no new finding, and exits 1",
  "run 1 in JSON has two new findings and no open or closed one",
  "run 2 with --output=github annotates the open finding, not the closed one, and counts both",
  "run 2 sends the carry section with both earlier findings, each with its text",
  "run 2 sends only the changed file as diff and lists the other as unchanged",
  "run 2 asks about a file that did not change with the hint that says so",
  "run 2 is one more AI call with the same system prompt",
  "four runs: run 1 has two new findings",
  "four runs: the same head again keeps both findings open and exits 1",
  "four runs: the same head again sends the model no file, only the earlier findings",
  "four runs: a fix for divide closes it and leaves the percent helper open, exit 0",
  "four runs: the fixed file is judged with its diff, not as unchanged, even after a run that skipped it",
  "four runs: a fix for the percent helper closes it, nothing is left open, exit 0",
  "four runs: run 4 asks only about the finding still open",
  "the stored run holds the findings, the files, the seen paths, the guide time and the head",
  "the same head again keeps both findings, the head and every seen path",
  "a fix moves the stored head, drops the closed finding and still counts both files as seen",
  "when everything is closed the stored run has no finding",
  "--fresh calls what the model finds new and keeps nothing open or closed",
  "--fresh stores this run: its one finding, under new ids, and the new head",
  "a guide rebuilt since the last run judges the pull request as a first review",
  "a force-push judges the rewritten branch as a first review",
  "a local review of the same repository does not see the pull request runs",
  "the exit code is 1 exactly when a blocking finding is still standing",
]);

test("cli-pr-carry checks: the same list, in order, for a made-up run of every step", async () => {
  assert.deepEqual(await rows("fake"), FAKE);
});

test("cli-pr-carry checks: a live run skips the same checks with the same reason", async () => {
  const expected = FAKE.map(([name, ok, detail]): Row =>
    LIVE_SKIPPED.has(name)
      ? [name, true, detail, "live AI: the answers are the model's"]
      : [name, ok, detail],
  );
  assert.deepEqual(await rows("live"), expected);
});
