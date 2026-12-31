// Runs bench-core-v3 for real as a child process, against a fake gh and a fake
// OpenRouter server. No network and no paid call. The script writes under the
// working directory, so each test gets a temporary one and the real results
// folder is never touched.
//
// The benchmark builds its own provider for every review, so the in-process
// `CM_FAKE_AI` switch never reaches it. The fake server is the same fake AI at
// the wire, and it keeps every request body so a test can read the prompt.
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type FakeOpenRouter,
  startFakeOpenRouter,
} from "../../src/testing/fake_openrouter.ts";
import {
  envToObject,
  makeTempDir,
  mkdir,
  readTextFile,
  remove,
  stat,
  writeTextFile,
} from "../../src/util/runtime.ts";
import { Command, runtimeExecPath } from "../../src/testing/runtime.ts";

const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO = "o/r";
const BASE = "o-r-comaintainer";
const MARKER = "MARKER-SENTENCE-FOR-THE-PROMPT-FILE";

// Both pull requests get this one finding. On the defective row it sits on
// the gold line, so the match needs no judge model. On the control row it is
// a severe finding, so it counts as a false one.
const REVIEW_JSON = JSON.stringify({
  findings: [
    {
      severity: "P2",
      blocking: false,
      path: "src/app.ts",
      lineFrom: 4,
      lineTo: 4,
      symbol: "helper",
      title: "The helper ignores its argument",
      body: "The helper accepts an argument but never reads it, so the new behavior is never applied.",
    },
  ],
});

const LEDGER = {
  rows: [
    {
      repo: REPO,
      pr: 1,
      is_control: true,
      base_commit: "a1",
      head_commit: "b1",
      fix_commit: null,
      merge_commit: "c1",
      ref_before: "1970-01-01T00:00:00Z",
      defects: [],
    },
    {
      repo: REPO,
      pr: 2,
      is_control: false,
      base_commit: "a2",
      head_commit: "b2",
      fix_commit: null,
      merge_commit: "c2",
      ref_before: "1970-01-01T00:00:00Z",
      defects: [
        {
          id: "X1",
          path: "src/app.ts",
          from_line: 4,
          to_line: 4,
          side: "right",
          axis: "diff_local",
          class: "logic",
          quote: "x",
          why: "y",
        },
      ],
    },
  ],
};

// `gh api <endpoint>`: only the endpoints a snapshot review reads.
const FAKE_GH = `
const endpoint = process.argv.slice(2).find((arg) => arg !== "api") ?? "";
if (/\\/pulls\\/3(\\D|$)/.test(endpoint)) {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
const out = (body) => process.stdout.write(JSON.stringify(body) + "\\n");
if (/\\/pulls\\/\\d+$/.test(endpoint)) {
  out({ title: "t", body: "b", state: "open", head: { sha: "b" }, base: { ref: "main" } });
} else if (/\\/(comments|reviews)/.test(endpoint)) {
  out([]);
} else if (/\\/contents\\/.*ref=fixed$/.test(endpoint)) {
  out({ content: Buffer.from("e\\n").toString("base64") });
} else if (/\\/contents\\/.*ref=broken$/.test(endpoint)) {
  out({ content: "not base64!" });
} else if (/\\/compare\\//.test(endpoint)) {
  out({ files: [{ filename: "src/app.ts", changes: 1, additions: 1, deletions: 0,
    patch: "@@ -1,3 +1,4 @@\\n a\\n b\\n c\\n+d" }] });
} else {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
`;

type Sandbox = {
  root: string;
  server: FakeOpenRouter;
  run: (extra: string[]) => Promise<{ code: number; out: string; err: string }>;
  read: (path: string) => Promise<string>;
  exists: (path: string) => Promise<boolean>;
  /** The system prompt of every review request so far. */
  reviewSystems: () => string[];
  cleanup: () => Promise<void>;
};

async function sandbox(
  fake: Parameters<typeof startFakeOpenRouter>[1] = {
    reviewJson: REVIEW_JSON,
  },
  ledger: object = LEDGER,
): Promise<Sandbox> {
  const root = await makeTempDir({ prefix: "cm-core-v3-" });
  const server = await startFakeOpenRouter("success", fake);
  await mkdir(join(root, "repos", REPO), { recursive: true });
  await writeTextFile(
    join(root, "repos", REPO, "PR_REVIEW_GUIDE.md"),
    "# Guide\n\nBe terse.\n",
  );
  await writeTextFile(join(root, "gh.mjs"), FAKE_GH);
  await writeTextFile(join(root, "ledger.json"), JSON.stringify(ledger));
  await writeTextFile(join(root, "checks.md"), `${MARKER}\n`);
  await writeTextFile(
    join(root, "config.json"),
    JSON.stringify({
      auth: "gh",
      ai: "openrouter",
      token: "fake-key",
      lowModel: "fake/model",
      highModel: "fake/model",
    }),
  );
  const env = {
    ...envToObject(),
    CM_CONFIG_PATH: join(root, "config.json"),
    CM_REPOS_DIR: join(root, "repos"),
    XDG_CONFIG_HOME: join(root, "xdg"),
    XDG_CACHE_HOME: join(root, "cache"),
    APPDATA: join(root, "appdata"),
    LOCALAPPDATA: join(root, "localappdata"),
    CM_GH_BIN: process.execPath,
    CM_GH_SCRIPT: join(root, "gh.mjs"),
    CM_OPENROUTER_URL: server.url,
    CM_FAKE_AI: undefined,
    CM_FAKE_REVIEW_FILE: undefined,
    CO_MAINTAINER_AI: undefined,
    CO_MAINTAINER_TOKEN: undefined,
  };
  return {
    root,
    server,
    async run(extra) {
      const result = await new Command(runtimeExecPath(), {
        args: [
          join(projectRoot, "benchmark/core_v3/run.ts"),
          `--ledger=${join(root, "ledger.json")}`,
          `--repo=${REPO}`,
          "--review-upstream",
          "--disable-codegraph",
          ...extra,
        ],
        cwd: root,
        env,
        stdout: "piped",
        stderr: "piped",
      }).output();
      return {
        code: result.code,
        out: new TextDecoder().decode(result.stdout),
        err: new TextDecoder().decode(result.stderr),
      };
    },
    read: (path) => readTextFile(join(root, "benchmark/core_v3/results", path)),
    exists: (path) =>
      stat(join(root, "benchmark/core_v3/results", path)).then(
        () => true,
        () => false,
      ),
    reviewSystems() {
      // Only a review asks for the findings schema.
      return server.requests
        .filter((body) => body.response_format !== undefined)
        .map((body) => {
          const messages = body.messages as { role: string; content: string }[];
          return messages.find((m) => m.role === "system")?.content ?? "";
        });
    },
    async cleanup() {
      await server.close();
      await remove(root, { recursive: true });
    },
  };
}

function must(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
}

test("a labelled run leaves the baseline and a second label beside it", async () => {
  const box = await sandbox();
  try {
    const plain = await box.run([]);
    must(plain.code === 0, `baseline run failed: ${plain.err}${plain.out}`);
    const baseline = await box.read(`${BASE}.json`);
    must(
      JSON.parse(baseline).controlFalsePositiveTotal === 1,
      `the fake review is scored: ${plain.out}`,
    );

    for (const label of ["checks", "other"]) {
      const labelled = await box.run([`--label=${label}`]);
      must(labelled.code === 0, `${label} run failed: ${labelled.err}`);
    }

    must(
      (await box.read(`${BASE}.json`)) === baseline,
      "the baseline result was overwritten by a labelled run",
    );
    must(JSON.parse(baseline).label === null, "the baseline has no label");
    must(
      await box.exists(`${BASE}/detail.json`),
      "the baseline detail.json is still there",
    );
    for (const label of ["checks", "other"]) {
      const result = JSON.parse(await box.read(`${BASE}-${label}.json`));
      must(result.label === label, `${label}: label is recorded`);
      must(result.runs === 1, `${label}: one run`);
      must(
        await box.exists(`${BASE}-${label}/detail.json`),
        `${label}: detail.json`,
      );
      must(
        await box.exists(`${BASE}-${label}/o-r-1.md`),
        `${label}: review .md for the control row`,
      );
      must(
        await box.exists(`${BASE}-${label}/o-r-2.md`),
        `${label}: review .md for the defective row`,
      );
    }
  } finally {
    await box.cleanup();
  }
});

test("--runs=2 writes each run and reports mean and spread", async () => {
  const box = await sandbox();
  try {
    const run = await box.run(["--runs=2", "--label=twice"]);
    must(run.code === 0, `run failed: ${run.err}${run.out}`);
    for (const n of [1, 2]) {
      const one = JSON.parse(await box.read(`${BASE}-twice-run${n}.json`));
      must(one.run === n && one.runs === 2, `run ${n} is numbered`);
      must(
        await box.exists(`${BASE}-twice-run${n}/detail.json`),
        `run ${n} detail.json`,
      );
    }
    const summary = JSON.parse(await box.read(`${BASE}-twice-runs.json`));
    must(summary.runs === 2, "summary names the run count");
    must(summary.perRun.length === 2, "summary keeps both runs");
    // The fake AI answers the same way each time: one hit on the defective
    // row and one severe finding on the control row. The spread math itself
    // is tested in repeat.test.ts, where the runs differ.
    must(summary.summary.recall.mean === 1, "recall mean");
    must(summary.summary.recall.stddev === 0, "recall stddev with equal runs");
    must(summary.summary.controlFalsePositiveTotal.mean === 1, "control fp");
    must(summary.summary.controlNiceToHaveTotal.mean === 0, "P3 counted apart");
    must(run.out.includes("MEAN AND SPREAD over 2 runs"), "console summary");
    // The run turned codegraph off, and the result says so for the run and
    // for each pull request.
    must(summary.perRun[0].codegraphRequested === false, "codegraph asked");
    must(
      summary.perRun[0].reports.every(
        (r: { codegraphState: string }) => r.codegraphState === "disabled",
      ),
      "per pull request codegraph state",
    );
    must(summary.summary.codegraphDisabledPrs.mean === 2, "disabled count");
    must(summary.summary.codegraphUsedPrs.mean === 0, "used count");
    must(summary.summary.failedDefectivePrs.max === 0, "no failed review");
    must(summary.summary.totalCost !== null, "cost is known with a fake AI");
    // The single-run names are not used when the run repeats.
    must(!(await box.exists(`${BASE}-twice.json`)), "no unnumbered result");
  } finally {
    await box.cleanup();
  }
});

test("--system-prompt-file reaches every review in the run", async () => {
  const box = await sandbox();
  try {
    const without = await box.run([]);
    must(without.code === 0, `plain run failed: ${without.err}${without.out}`);
    const plain = box.reviewSystems();
    must(plain.length >= 2, `one review per pull request, saw ${plain.length}`);
    must(
      plain.every((system) => !system.includes(MARKER)),
      "the marker is absent without the flag",
    );
    const seen = plain.length;

    const run = await box.run([
      `--system-prompt-file=${join(box.root, "checks.md")}`,
      "--label=withprompt",
      "--runs=2",
    ]);
    must(run.code === 0, `run failed: ${run.err}${run.out}`);
    const added = box.reviewSystems().slice(seen);
    // Two pull requests in two runs. A review that retries sends more.
    must(added.length >= 4, `expected 4 reviews, saw ${added.length}`);
    for (const system of added) {
      must(
        system.includes(`CUSTOM REVIEW INSTRUCTIONS:\n${MARKER}`),
        "a review went out without the prompt file",
      );
      must(system.includes("Be terse."), "the guide is still in the prompt");
    }
    const result = JSON.parse(await box.read(`${BASE}-withprompt-run1.json`));
    must(
      String(result.systemPromptFile).endsWith("checks.md"),
      "the result names the prompt file",
    );
  } finally {
    await box.cleanup();
  }
});

test("a bad label, a bad run count, a missing prompt file and ocr with a prompt file are refused", async () => {
  const box = await sandbox();
  try {
    const label = await box.run(["--label=../escape"]);
    must(label.code !== 0, "path in a label is refused");
    must(label.err.includes("--label"), `label error: ${label.err}`);

    const runs = await box.run(["--runs=0"]);
    must(runs.code !== 0, "--runs=0 is refused");
    must(runs.err.includes("--runs"), `runs error: ${runs.err}`);

    const missing = await box.run([
      "--label=x",
      `--system-prompt-file=${box.root}/nope.md`,
    ]);
    must(missing.code !== 0, "a missing prompt file is refused");
    must(
      missing.err.includes("--system-prompt-file"),
      `prompt file error: ${missing.err}`,
    );

    const ocr = await box.run([
      "--runner=ocr",
      "--label=x",
      `--system-prompt-file=${join(box.root, "checks.md")}`,
    ]);
    must(ocr.code !== 0, "ocr with a prompt file is refused");
    must(ocr.err.includes("--runner=ocr"), `ocr error: ${ocr.err}`);
    must(
      !(await box.exists(`${BASE}.json`)),
      "a refused run writes no results",
    );
    must(
      box.server.requests.length === 0,
      "a refused run sends no request to the AI",
    );
  } finally {
    await box.cleanup();
  }
});

test("a prompt file needs a label, so the baseline is never overwritten", async () => {
  const box = await sandbox();
  try {
    const checks = join(box.root, "checks.md");
    for (const extra of [[], ["--runs=2"]]) {
      const run = await box.run([`--system-prompt-file=${checks}`, ...extra]);
      must(run.code !== 0, `refused without a label (${extra})`);
      must(run.err.includes("needs --label"), `label error: ${run.err}`);
    }
    must(!(await box.exists(`${BASE}.json`)), "no baseline file written");
    must(!(await box.exists(`${BASE}-run1.json`)), "no repeat file written");
    must(!(await box.exists(`${BASE}-runs.json`)), "no summary written");
    must(box.server.requests.length === 0, "no request reached the AI");
  } finally {
    await box.cleanup();
  }
});

test("an empty prompt path or an empty prompt file is a usage error", async () => {
  const box = await sandbox();
  try {
    await writeTextFile(join(box.root, "blank.md"), "  \n\t\n");
    const empty = await box.run(["--label=x", "--system-prompt-file="]);
    must(empty.code !== 0, "an empty path is refused");
    must(empty.err.includes("needs a path"), `empty path error: ${empty.err}`);
    const blank = await box.run([
      "--label=x",
      `--system-prompt-file=${join(box.root, "blank.md")}`,
    ]);
    must(blank.code !== 0, "a blank file is refused");
    must(blank.err.includes("is empty"), `blank file error: ${blank.err}`);
    must(!(await box.exists(`${BASE}-x.json`)), "nothing written");
    must(box.server.requests.length === 0, "no request reached the AI");
  } finally {
    await box.cleanup();
  }
});

test("a judge that is the review's model stops the run before any model call", async () => {
  const box = await sandbox();
  try {
    // The sandbox config reviews with fake/model as both low and high model.
    const run = await box.run(["--judge-model=fake/model"]);
    must(run.code !== 0, `the run was not stopped: ${run.out}`);
    must(
      run.err.includes("The judge model fake/model") &&
        run.err.includes("review's low and high model"),
      `the message names the model and its roles: ${run.err}`,
    );
    must(box.server.requests.length === 0, "no model was called");
    must(!(await box.exists(`${BASE}.json`)), "no result file was written");
  } finally {
    await box.cleanup();
  }
});

test("--allow-same-judge runs it and marks the result and the summary", async () => {
  const box = await sandbox();
  try {
    const run = await box.run([
      "--judge-model=fake/model",
      "--allow-same-judge",
    ]);
    must(run.code === 0, `run failed: ${run.err}${run.out}`);
    const result = JSON.parse(await box.read(`${BASE}.json`));
    must(result.judgeSameAsReviewer === true, "result is marked");
    must(result.judgeModel === "fake/model", "judge model recorded");
    must(
      result.lowModel === "fake/model" && result.highModel === "fake/model",
      "review models recorded",
    );
    const lines = run.out.split("\n");
    const all = lines.findIndex((line) => line.startsWith("ALL "));
    must(all > 0, `summary printed: ${run.out}`);
    must(
      lines[all - 1].startsWith("SAME-MODEL JUDGED: the judge fake/model"),
      `the summary's first line says so: ${lines[all - 1]}`,
    );
  } finally {
    await box.cleanup();
  }
});

test("a separate judge records every model and is not marked", async () => {
  const box = await sandbox();
  try {
    const run = await box.run(["--runs=2", "--label=models"]);
    must(run.code === 0, `run failed: ${run.err}${run.out}`);
    for (const file of [
      `${BASE}-models-run1.json`,
      `${BASE}-models-runs.json`,
    ]) {
      const result = JSON.parse(await box.read(file));
      must(result.judgeModel === "openai/gpt-oss-120b", `${file}: judge`);
      must(result.lowModel === "fake/model", `${file}: low model`);
      must(result.highModel === "fake/model", `${file}: high model`);
      must(result.judgeSameAsReviewer === false, `${file}: not marked`);
    }
    must(!run.out.includes("SAME-MODEL JUDGED"), "no same-judge line");
  } finally {
    await box.cleanup();
  }
});

test("a judge match is scored and priced, and a failed review is reported", async () => {
  const defective = LEDGER.rows[1];
  const box = await sandbox(
    {
      // The judge prompt lists the findings. Every other request is a review.
      chatContent: (prompt) =>
        prompt.includes("PREDICTED:")
          ? '[{"predicted":0,"gold":0}]'
          : REVIEW_JSON,
      chatCost: 0.25,
    },
    {
      rows: [
        {
          ...defective,
          // Far from the finding, so only the judge can match the two.
          defects: [{ ...defective.defects[0], from_line: 90, to_line: 90 }],
        },
        { ...defective, pr: 3 },
      ],
    },
  );
  try {
    const run = await box.run([]);
    must(run.code === 0, `run failed: ${run.err}${run.out}`);
    const result = JSON.parse(await box.read(`${BASE}.json`));
    const [judged, failed] = result.reports;
    must(judged.tp === 1 && judged.fp === 0 && judged.fn === 0, "judge match");
    must(judged.cost === 0.5, `review and judge cost, saw ${judged.cost}`);
    must(judged.tokens === 30, `review and judge tokens, saw ${judged.tokens}`);
    must(failed.codegraphState === "failed", "failed state");
    must(failed.timeKnown === false, "failed time is unknown");
    must(failed.fn === 1 && failed.tokens === 0, "failed row counts as a miss");
    must(result.failedDefectivePrs === 1, "failed count");
    must(run.out.includes(`${REPO}#3  FAILED  `), `failed line: ${run.out}`);
    const detail = JSON.parse(await box.read(`${BASE}/detail.json`));
    must(detail.details[0].pairs.length === 1, "the judge pair is kept");
    must(detail.details[1].review.startsWith("ERROR: "), "error is the review");
    must(detail.details[1].unmatchedGold.length === 1, "gold left unmatched");
  } finally {
    await box.cleanup();
  }
});

test("suggestions are counted, and a row whose counts cannot be read has none", async () => {
  const defective = LEDGER.rows[1];
  const finding = JSON.parse(REVIEW_JSON).findings[0];
  const box = await sandbox(
    {
      reviewJson: JSON.stringify({
        findings: [{ ...finding, suggestion: "e" }],
      }),
    },
    {
      rows: [
        { ...defective, fix_commit: "fixed" },
        { ...defective, pr: 4, fix_commit: "broken" },
      ],
    },
  );
  try {
    const run = await box.run([]);
    must(run.code === 0, `run failed: ${run.err}${run.out}`);
    const result = JSON.parse(await box.read(`${BASE}.json`));
    const counts = result.reports.map(
      (r: Record<string, number>) =>
        `${r.suggested}/${r.validSuggestions}/${r.suggestionsMatchingFix}`,
    );
    must(counts.join(" ") === "1/1/1 0/0/0", `suggestion counts: ${counts}`);
    must(
      run.out.includes(`${REPO}#4  suggestion stats failed  `),
      `failed line: ${run.out}`,
    );
  } finally {
    await box.cleanup();
  }
});
