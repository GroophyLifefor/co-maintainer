/** What `review owner/repo N` does across its steps, as a real process: the
 * GitHub and model calls in order, everything it prints, the exit code and the
 * dashboard rows. GitHub is a small script that logs each call, the model is
 * the fake OpenRouter.
 *
 * `CM_WRITE_REVIEW_PR_FIXTURE=1` records the fixture again.
 */
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeOpenRouter } from "../testing/fake_openrouter.ts";
import { isolateTestFile } from "../testing/locations.ts";
import {
  Command,
  runtimeExecPath,
  runtimeRunArgs,
} from "../testing/runtime.ts";
import {
  envToObject,
  makeTempDir,
  mkdir,
  remove,
  writeTextFile,
} from "../util/runtime.ts";

isolateTestFile();

const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const FIXTURE = join(import.meta.dirname, "fixtures/review_pr_exchange.json");
const REPO = "acme/widgets";

/** Plain .mjs: it runs as its own process, without the type-stripping loader. */
const FAKE_GH = `
import { appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.CM_CALLS, "gh " + args.join(" ") + "\\n");
const endpoint = args.find((a, i) => i > 0 && !a.startsWith("-")) ?? "";
const path = endpoint.split("?")[0];
function out(body) { process.stdout.write(JSON.stringify(body) + "\\n"); }
function missing() { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
if (existsSync(process.env.CM_CALLS + ".down")) missing();
if (/\\/compare\\//.test(path)) {
  out({ status: "identical" });
} else if (path === "repos/acme/widgets/pulls/7/files") {
  out(args.join(" ").includes("page=2") ? [] : [{
    filename: "a.ts", status: "added", additions: 2, deletions: 0, changes: 2,
    patch: "@@ -0,0 +1,2 @@\\n+const a = read()\\n+use(a.value)",
  }]);
} else if (path === "repos/acme/widgets/pulls/7") {
  out({ title: "Add things", body: "", head: { sha: "sha1", ref: "feature" }, base: { ref: "main", sha: "base0" } });
} else if (/^repos\\/acme\\/widgets\\/.*\\/(comments|reviews)$/.test(path)) {
  out([]);
} else {
  missing();
}
`;

const FINDING = {
  severity: "P1",
  blocking: true,
  path: "a.ts",
  lineFrom: 2,
  lineTo: 2,
  title: "The value is not validated",
  body: "The value is used before it is checked.",
};

type Run = {
  code: number;
  calls: string[];
  /** Every request body the model was sent, prompt included. */
  sent: unknown[];
  stdout: string;
  stderr: string;
  rows: unknown[];
  summary?: string;
};

type Setup = {
  config?: Record<string, unknown>;
  /** Extra environment of the next runs. */
  env?: Record<string, string>;
};

type Harness = {
  root: string;
  review: (extra: string[]) => Promise<Run>;
  answer: (content: string) => void;
  /** Every GitHub call answers 404 from now on. */
  breakGitHub: () => void;
};

function dashboardRows(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT reviews.kind, reviews.status, reviews.pr_number, reviews.model,
           reviews.findings_count, reviews.tokens_in, reviews.tokens_out,
           reviews.cost_status, jobs.type, jobs.error
         FROM reviews JOIN jobs ON jobs.id = reviews.job_id
         ORDER BY reviews.rowid`,
      )
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Blanks what differs between two runs: the temp folder, clocks and ids. */
function masked(text: string, root: string): string {
  return (
    text
      .replaceAll(root, "<root>")
      .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
      .replace(/("durationMs": ?)\d+/g, "$10")
      .replace(/("builtAt":)"[^"]+"/g, '$1"<time>"')
      .replace(/guide built \d{4}-\d\d-\d\d/g, "guide built <date>")
      // git words the refused clone differently per version and platform.
      .replace(/(search unavailable · )[^\n]*/g, "$1<git error>")
      // The cache folder is in a different place on each platform.
      .replace(/(cloning [^ ]+ into )[^\n]*/g, "$1<clone>")
      .replace(/\b\d+(\.\d+)?(ms|s)\b/g, "<time>")
      // The punctuation check would read the fixture's semicolons as ours.
      .replaceAll("\x3b", "<semicolon>")
  );
}

/** Some reads run at the same time, so which child logs first is chance. Each
 * such neighbouring pair is put in one order. */
const PARALLEL = [
  [/pulls\/7(\?| |$)/, /pulls\/7\/files/],
  [/issues\/7\/comments/, /pulls\/7\/reviews/],
] as const;

function steadyCalls(calls: string[]): string[] {
  const out = [...calls];
  for (let i = 0; i + 1 < out.length; i++) {
    const swapped = PARALLEL.some(
      ([first, second]) => second.test(out[i]!) && first.test(out[i + 1]!),
    );
    if (swapped) [out[i], out[i + 1]] = [out[i + 1]!, out[i]!];
  }
  return out;
}

async function withPullRequest(
  setup: Setup,
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const created = await makeTempDir({ prefix: "cm-pr-steps-" });
  let content = JSON.stringify({ findings: [FINDING] });
  let server: Awaited<ReturnType<typeof startFakeOpenRouter>> | undefined;
  try {
    const root = realpathSync(created);
    const calls = `${root}/calls.log`;
    const openRouter = await startFakeOpenRouter("success", {
      chatContent: () => {
        appendFileSync(calls, "model\n");
        return content;
      },
    });
    server = openRouter;
    await mkdir(`${root}/repos/${REPO}`, { recursive: true });
    await writeTextFile(
      `${root}/repos/${REPO}/PR_REVIEW_GUIDE.md`,
      "# Review guide\n\nValidate values.\n",
    );
    await writeTextFile(
      `${root}/config.json`,
      `${JSON.stringify({
        auth: "gh",
        ai: "openrouter",
        token: "fake-key",
        lowModel: "fake/model",
        highModel: "fake/model",
        ...setup.config,
      })}\n`,
    );
    await writeTextFile(`${root}/gh.mjs`, FAKE_GH);
    await writeTextFile(`${root}/intent.md`, "Add a call.\n");
    const review = async (extra: string[]): Promise<Run> => {
      writeFileSync(calls, "");
      const summaryPath = `${root}/summary.md`;
      writeFileSync(summaryPath, "");
      const before = openRouter.requests.length;
      const result = await new Command(runtimeExecPath(), {
        args: runtimeRunArgs(join(projectRoot, "main.ts"), [
          "review",
          REPO,
          "7",
          "--disable-codegraph",
          "--review-upstream",
          ...extra,
        ]),
        cwd: root,
        env: {
          ...envToObject(),
          CM_CONFIG_PATH: `${root}/config.json`,
          CM_REPOS_DIR: `${root}/repos`,
          CM_OPENROUTER_URL: openRouter.url,
          CM_GH_BIN: process.execPath,
          CM_GH_SCRIPT: `${root}/gh.mjs`,
          CM_CALLS: calls,
          CM_APP_DB: `${root}/app.db`,
          LOCALAPPDATA: `${root}/localappdata`,
          XDG_CACHE_HOME: `${root}/cache`,
          XDG_DATA_HOME: `${root}/data`,
          GITHUB_STEP_SUMMARY: summaryPath,
          CM_FAKE_AI: undefined,
          CM_FAKE_REVIEW_FILE: undefined,
          CM_EXTENSIONS_DISABLED: undefined,
          NO_COLOR: "1",
          // The clone for repository search must not leave this machine.
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${root}/nowhere/.insteadOf`,
          GIT_CONFIG_VALUE_0: "https://github.com/",
          ...setup.env,
        },
        stdout: "piped",
        stderr: "piped",
        timeoutMs: 60_000,
      }).output();
      const summary = readFileSync(summaryPath, "utf8");
      return {
        code: result.code,
        calls: steadyCalls(
          readFileSync(calls, "utf8").split("\n").filter(Boolean),
        ),
        sent: openRouter.requests
          .slice(before)
          .map((request) => JSON.parse(masked(JSON.stringify(request), root))),
        stdout: masked(new TextDecoder().decode(result.stdout), root),
        stderr: masked(new TextDecoder().decode(result.stderr), root),
        rows: dashboardRows(`${root}/app.db`),
        ...(summary ? { summary: masked(summary, root) } : {}),
      };
    };
    await body({
      root,
      review,
      answer: (next) => {
        content = next;
      },
      breakGitHub: () => writeFileSync(`${calls}.down`, ""),
    });
  } finally {
    try {
      await server?.close();
    } finally {
      await remove(created, { recursive: true });
    }
  }
}

/** Compares one scenario with its part of the fixture. */
function matches(name: string, runs: Run[]): void {
  const stored = existsSync(FIXTURE)
    ? (JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, Run[]>)
    : {};
  if (process.env.CM_WRITE_REVIEW_PR_FIXTURE === "1") {
    stored[name] = runs;
    writeFileSync(FIXTURE, `${JSON.stringify(stored, null, 2)}\n`);
    return;
  }
  assert.deepStrictEqual(runs, stored[name]);
}

/** A companion the fake GitHub cannot read, so its warning and its `--json`
 * entry go through every output. */
const COMPANIONS = {
  repos: { [REPO]: { companions: ["acme/library"] } },
};

test("a pull request review calls, prints, records and exits as before in each output", async () => {
  await withPullRequest(
    { config: COMPANIONS },
    async ({ root, review, answer }) => {
      const json = await review([
        "--json",
        `--intent-file=${root}/intent.md`,
        "--branch=other",
      ]);
      // The finding stays open and the model reports none of its own.
      answer(
        JSON.stringify({
          findings: [],
          previousFindings: [{ id: "F1", state: "open" }],
        }),
      );
      const human = await review(["--log-time"]);
      const github = await review(["--output=github"]);
      matches("outputs", [json, human, github]);
      assert.deepEqual([json.code, human.code, github.code], [1, 1, 1]);
    },
  );
});

test(
  "a pull request review runs its extensions and decides the exit code with them",
  { skip: process.platform === "win32" && "POSIX shell command" },
  async () => {
    await withPullRequest(
      {
        config: {
          extensions: [
            {
              name: "probe",
              command: "exit 1",
              repos: "*",
              parallelism: false,
              priority: 0,
              failFast: false,
              retryOnFailTimes: 0,
              maxRequestedRetries: 0,
              timeoutSeconds: 30,
            },
          ],
        },
      },
      async ({ review, answer }) => {
        answer(JSON.stringify({ findings: [] }));
        const json = await review(["--json"]);
        const human = await review([]);
        matches("extensions", [json, human]);
      },
    );
  },
);

test("a failed pull request review records only what it already paid for", async () => {
  await withPullRequest({}, async ({ review, answer, breakGitHub }) => {
    answer("not a findings answer");
    const paid = await review(["--json"]);
    breakGitHub();
    const unpaid = await review(["--json"]);
    // The failing reads and their probes run side by side: how many land
    // before the process exits, and in which order, is chance.
    unpaid.calls = [...new Set(unpaid.calls)].sort();
    matches("failures", [paid, unpaid]);
    assert.equal(paid.code, 3);
    assert.equal(paid.rows.length, 1);
    assert.equal(unpaid.rows.length, 1);
  });
});

test("a pull request review with another sign-in stops before GitHub", async () => {
  await withPullRequest({}, async ({ review }) => {
    const run = await review(["--json", "--auth=pat", "--github-pat=fake"]);
    matches("auth", [run]);
    assert.deepEqual(run.calls, []);
  });
});
