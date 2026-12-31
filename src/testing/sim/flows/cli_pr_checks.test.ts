/** The cli-pr flow's check list, pinned: every check's name, result, detail
 * and skip reason, in order, for a sim in which no CLI run happened. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import cliPr, { TITLES } from "./cli_pr.ts";

type Row = [
  name: string,
  ok: boolean | undefined,
  detail: string,
  skipped?: string,
];

const FAKE: Row[] = [
  [
    "human review prints the findings and exits 1 on a blocking one",
    false,
    "no run, 0 chars",
  ],
  [
    "human review lists the blocking finding before the others",
    false,
    "P1, then P2, then P3",
  ],
  [
    "human review names the guide build and the codegraph state",
    false,
    "codegraph is not installed in the sandbox, and the flag was not given",
  ],
  [
    "human review prints no legend, no progress and no cost line on stdout",
    true,
    "stdout holds the review only",
  ],
  [
    "human review keeps the progress lines and the run line on stderr",
    false,
    "stderr is what a terminal shows next to the review",
  ],
  [
    "the run line reports the tokens the AI calls used",
    false,
    "the Done line on stderr matches the run's completions",
  ],
  [
    "the review prompt holds the pull request's title, body and state",
    false,
    "0 chars",
  ],
  [
    "the review prompt lists every changed file and the existing comments",
    false,
    "scripts/deploy.sh, src/format.ts, src/math.ts, test/math.test.ts",
  ],
  [
    "the review prompt holds each file's diff with line numbers, the file outside the guide too",
    false,
    "4 files",
  ],
  [
    "the system prompt holds the guides init wrote",
    false,
    "SKILL.md as the review guide, CODEBASE.md as the conventions",
  ],
  [
    "the review asks the high model for structured JSON and offers the diagram tool",
    false,
    "model, response_format and tools of the first request",
  ],
  [
    "the review is one AI call, with no retry and no summary call",
    false,
    "review_pull_request only",
  ],
  [
    "each review reads exactly the pull request, its comments, its reviews and its files",
    false,
    "review, human output:  | review, --json:  | review, --output=github:  | review a clean pull request:  | review a closed pull request:  | review a merged pull request:  | review with a tool round:  | review under the severity rule:  | review with more findings than GitHub annotates: ",
  ],
  [
    "a review reaches GitHub only through gh, with reads only",
    false,
    "0 calls",
  ],
  [
    "nothing is written to GitHub",
    false,
    "0 writes, only the person's own comment exists",
  ],
  [
    "a review that finished answered every GitHub call with 200",
    true,
    "no error status in the finished reviews",
  ],
  [
    "--json prints one JSON document with the documented fields",
    false,
    "stdout is not one JSON line",
  ],
  ["--json findings, summary counts and exit code agree", false, "no run"],
  [
    "--json usage equals what the AI calls used",
    false,
    "tokensIn and tokensOut of the run's answered calls",
  ],
  ["--json review is one AI call", false, "0 calls"],
  [
    "--output=github prints one annotation per finding, errors first, and nothing else",
    false,
    "0 lines, no run",
  ],
  [
    "--output=github writes the job summary with every finding and the run line",
    false,
    "0 chars",
  ],
  [
    "annotations stop at ten errors and ten warnings and one notice counts the rest",
    false,
    "0 lines",
  ],
  [
    "a finding's text cannot start a workflow command or a link",
    undefined,
    "every stdout line is an annotation, the text is escaped",
  ],
  [
    "the job summary lists all findings even when GitHub shows twenty",
    false,
    "24 rows",
  ],
  ["a clean pull request prints no findings and exits 0", false, "no run"],
  [
    "a closed pull request is read and reviewed, and the prompt says it is closed",
    false,
    "no run",
  ],
  ["a closed pull request's non-blocking finding exits 0", false, "no run"],
  [
    "a merged pull request is read and reviewed, and the prompt says it is closed",
    false,
    "no run",
  ],
  ["a merged pull request is reviewed in one AI call", false, "0 review calls"],
  [
    "a merged pull request still shows its files in the prompt",
    false,
    "no changedFiles",
  ],
  [
    "a pull request that does not exist exits 2, prints nothing on stdout and calls no AI",
    false,
    "no run",
  ],
  [
    "a pull request that does not exist is named as the pull request, not as a missing repository",
    false,
    "stdout is not JSON",
  ],
  [
    "with --json the same error is one JSON document with the exit code",
    false,
    "stdout is not JSON",
  ],
  [
    "a repository GitHub does not know exits 2 with the gh hint and calls no AI",
    false,
    "no run",
  ],
  [
    "no guides: no AI call, no write and the message says to run init",
    false,
    "no run",
  ],
  [
    "no guides: the exit code is the documented 2 for a missing init",
    false,
    "no run",
  ],
  [
    "after a push the review reads the new head and sends the changed diff",
    false,
    "the second prompt holds the guard, the first does not",
  ],
  [
    "after a push the review sends the same system prompt",
    false,
    "the guides did not change",
  ],
  [
    "after a push the review is one more AI call with the same system prompt",
    false,
    "the guides did not change",
  ],
  [
    "after a push the blocking finding is gone and the exit code is 0",
    false,
    "no run",
  ],
  [
    "the review looks at the pushed commit: the scope step counts two commits",
    false,
    "the push step saw 2 commits, the first review 1",
  ],
  [
    "after the default branch moved, the scope step counts only the pull request's own commit",
    true,
    "no scope line",
    "product bug: the cached clone is never fetched, so its local main is the old one and commits merged since count as the pull request's own",
  ],
  [
    "a tool round: the model asks for a syntax page, gets it, and answers in a second call",
    false,
    "0 calls, tool calls ",
  ],
  [
    "a tool round keeps one system prompt and one first message across rounds",
    false,
    "the prompt cache stays valid",
  ],
  [
    "the review calls of the tool step share one system prompt and one first message",
    false,
    "the prompt cache stays valid, whatever number of rounds the model took",
  ],
  [
    "a tool round is logged and its tokens add up in the run line",
    false,
    "round 1 logged, both calls counted in tokens in and out",
  ],
  [
    "the tool step's run line adds up the tokens of all its calls",
    false,
    "the Done line on stderr matches the step's completions",
  ],
  ["a tool round ends in a normal review", false, "no run"],
  [
    "a failed AI call exits 3, prints a JSON error and no findings",
    false,
    "no run",
  ],
  ["a failed AI call names the provider and the status", false, ""],
  [
    "a failed AI call writes nothing to GitHub and the failures are in the trace",
    false,
    "0 AI requests",
  ],
  [
    "a P1 the model calls non-blocking passes under the model rule and blocks under severity",
    false,
    "model no run, severity no run",
  ],
  ["exit codes stay in the documented set", true, "0, 1, 2 or 3 for every run"],
  [
    "the exit code is 1 exactly when a blocking finding was printed",
    true,
    "printed blocking count and exit code agree in every run",
  ],
];

/** What a live run skips, with the reason it shows. */
const LIVE_SKIPS = new Map([
  [
    "human review prints the findings and exits 1 on a blocking one",
    "live AI: the answers are the model's",
  ],
  [
    "human review lists the blocking finding before the others",
    "live AI: the answers are the model's",
  ],
  [
    "the review is one AI call, with no retry and no summary call",
    "live AI: a real model may need a retry or call a tool",
  ],
  [
    "--json findings, summary counts and exit code agree",
    "live AI: the answers are the model's",
  ],
  ["--json review is one AI call", "live AI: the answers are the model's"],
  [
    "--output=github prints one annotation per finding, errors first, and nothing else",
    "live AI: the answers are the model's",
  ],
  [
    "--output=github writes the job summary with every finding and the run line",
    "live AI: the answers are the model's",
  ],
  [
    "annotations stop at ten errors and ten warnings and one notice counts the rest",
    "live AI: the answers are the model's",
  ],
  [
    "a finding's text cannot start a workflow command or a link",
    "live AI: the answers are the model's",
  ],
  [
    "the job summary lists all findings even when GitHub shows twenty",
    "live AI: the answers are the model's",
  ],
  [
    "a clean pull request prints no findings and exits 0",
    "live AI: the answers are the model's",
  ],
  [
    "a closed pull request's non-blocking finding exits 0",
    "live AI: the answers are the model's",
  ],
  [
    "a merged pull request is reviewed in one AI call",
    "live AI: the answers are the model's",
  ],
  [
    "after a push the review is one more AI call with the same system prompt",
    "live AI: the answers are the model's",
  ],
  [
    "after a push the blocking finding is gone and the exit code is 0",
    "live AI: the answers are the model's",
  ],
  [
    "a tool round: the model asks for a syntax page, gets it, and answers in a second call",
    "live AI: a real model may answer without calling the tool",
  ],
  [
    "a tool round keeps one system prompt and one first message across rounds",
    "live AI: a real model may answer without calling the tool",
  ],
  [
    "a tool round is logged and its tokens add up in the run line",
    "live AI: a real model may answer without calling the tool",
  ],
  [
    "a tool round ends in a normal review",
    "live AI: the answers are the model's",
  ],
  [
    "a P1 the model calls non-blocking passes under the model rule and blocks under severity",
    "live AI: the answers are the model's",
  ],
  [
    "the exit code is 1 exactly when a blocking finding was printed",
    "live AI: the answers are the model's",
  ],
]);

async function rows(mode: "fake" | "live"): Promise<Row[]> {
  const pulls = Object.fromEntries(
    Object.keys(TITLES).map((name, at) => [
      name,
      { number: at + 1, headSha: "" },
    ]),
  );
  const sim = {
    mode,
    state: { pulls },
    cliRuns: [],
    paths: { reposDir: "/nowhere" },
    options: () => ({ highModel: "simulate/high" }),
    github: { writes: [], reviews: [], checkRuns: [], comments: [] },
  };
  const results = await cliPr.checks!(sim as unknown as Sim);
  return results.map((result) => {
    const row: Row = [result.name, result.ok, result.detail ?? ""];
    if (result.skipped) row.push(result.skipped);
    return row;
  });
}

test("cli-pr checks: the same list, in order, when no run happened", async () => {
  assert.deepEqual(await rows("fake"), FAKE);
});

test("cli-pr checks: a live run skips the same checks with the same reasons", async () => {
  const expected = FAKE.map(([name, ok, detail, skipped]): Row => {
    const why = LIVE_SKIPS.get(name);
    if (why) return [name, true, detail, why];
    return skipped ? [name, ok, detail, skipped] : [name, ok, detail];
  });
  assert.deepEqual(await rows("live"), expected);
});
