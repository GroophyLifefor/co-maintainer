/** A provider that fails on extraction units must not cost the repository its
 * review guides.
 *
 * `init` and `sync` run as real child processes, and the dashboard jobs run in
 * this process. GitHub is a generated fake `gh` with three pull requests, so
 * one build sends four extraction units (three pull requests and the
 * repository files). The AI is a local HTTP server that can fail any of them.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { claimAndRun } from "./jobs.ts";
import { enqueueSetup, registerSetupJobHandler } from "./setup.ts";
import { writeUserConfig } from "../config.ts";
import { getJob } from "../store/jobs.ts";
import { activateRepo, getRepo } from "../store/repos.ts";
import {
  createCliHarness,
  writeHarnessConfig,
  type CliHarness,
  type CliResult,
} from "../testing/cli_harness.ts";
import { withDashboard } from "../testing/dashboard_pages.ts";
import { promptOf } from "../testing/fake_openrouter.ts";
import { setEnvFor } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";
import { makeTempDirSync, removeSync } from "../util/runtime.ts";

const REPO = "fixture/repo";
const ALL_UNITS = ["pr-1", "pr-2", "pr-3", "files"];
/** The files of an earlier build that a failed run must leave alone. */
const KEPT_FILES = [
  "PR_REVIEW_GUIDE.md",
  "PR_REVIEW_DETAILED_GUIDE.md",
  "RULES.json",
  "SKILL.md",
];
const GUIDE_FILES = ["PR_REVIEW_GUIDE.md", "PR_REVIEW_DETAILED_GUIDE.md"];

// ---- fake GitHub ----------------------------------------------------------

const ghDir = makeTempDirSync({ prefix: "cm-failed-units-gh-" });
const ghScript = `${ghDir}/gh.mjs`;
writeFileSync(
  ghScript,
  `const args = process.argv.slice(2)
const endpoint = args.slice(args[0] === "api" ? 1 : 0).find((a, i, all) =>
  !a.startsWith("-") && all[i - 1] !== "-X" && all[i - 1] !== "--input") ?? ""
const pull = (n) => ({
  number: n, title: "Change number " + n, state: "closed",
  merged_at: "2024-02-01T00:00:00Z", updated_at: "2024-02-01T00:00:00Z",
  created_at: "2024-01-20T00:00:00Z", additions: 10, deletions: 2,
  changed_files: 1, user: { login: "dev", type: "User" },
  base: { ref: "main" }, head: { ref: "feature-" + n },
})
const routes = [
  [/^repos\\/[^/]+\\/[^/]+$/, () => ({ full_name: "${REPO}", default_branch: "main" })],
  [/\\/releases/, () => []],
  [/\\/pulls\\/\\d+\\/files/, () => [{ filename: "src/app.ts", status: "modified",
    additions: 10, deletions: 2, changes: 12,
    patch: "@@ -1,3 +1,4 @@\\n+export const added = true;\\n" }]],
  [/\\/pulls\\/\\d+\\/(reviews|comments)/, () => []],
  [/\\/issues\\/\\d+\\/comments/, () => []],
  [/\\/pulls\\/(\\d+)(\\?.*)?$/, (m) => pull(Number(m[1]))],
  [/\\/pulls(\\?.*)?$/, () => [pull(1), pull(2), pull(3)]],
  [/\\/commits/, () => [{ sha: "abc123", commit: { message: "feat: add the thing",
    author: { date: "2024-01-20T00:00:00Z" } } }]],
  [/\\/git\\/trees/, () => ({ sha: "tree-sha", truncated: false, tree: [
    { path: "src/app.ts", type: "blob", sha: "blob-app" },
    { path: "package.json", type: "blob", sha: "blob-pkg" },
    { path: "README.md", type: "blob", sha: "blob-readme" }] })],
  [/\\/contents\\//, () => ({ path: "package.json", encoding: "base64",
    content: Buffer.from('{"name":"fixture-repo"}').toString("base64") })],
  [/^rate_limit$/, () => ({ resources: { core: { limit: 5000, remaining: 4999, reset: 1893456000 } } })],
]
for (const [match, body] of routes) {
  const found = match.exec(endpoint)
  if (found) {
    process.stdout.write(JSON.stringify(body(found)) + "\\n")
    process.exit(0)
  }
}
process.stderr.write("gh: Not Found (HTTP 404)\\n")
process.exit(1)
`,
);
after(() => removeSync(ghDir, { recursive: true }));

// ---- fake AI --------------------------------------------------------------

type World = {
  /** Every chat call answers 503. */
  down: boolean;
  /** Extraction units whose every call answers 503. */
  failing: Set<string>;
  /** Marks the answers of one build, so a rebuilt guide differs. */
  generation: string;
  /** Extraction answers carry no fact at all. */
  nothingToLearn: boolean;
  /** The extraction unit of every extraction call, in order. */
  units: string[];
};

function unitOf(prompt: string): string | undefined {
  if (prompt.includes("canonical repository files")) return "files";
  if (!prompt.includes("Analyze this pull request's")) return undefined;
  const number = /Change number (\d+)/.exec(prompt)?.[1];
  return number ? `pr-${number}` : undefined;
}

function answer(world: World, prompt: string): string {
  const mark = world.generation;
  const section = /Markdown for the "([^"]+)" section/.exec(prompt)?.[1];
  if (section) {
    return `## ${section}\n\n- Keep each change focused, ${mark} build.\n`;
  }
  if (prompt.includes("Write a Markdown review method")) {
    const passes = ["Behavior", "Safety", "Coverage"].map(
      (pass) =>
        `## ${pass}\n\n${Array.from(
          { length: 12 },
          (_, i) =>
            `- ${pass} check ${i + 1} of the ${mark} build · it can regress [1]`,
        ).join("\n")}\n\n**Exit check:** done.`,
    );
    return `# Review method\n\nHow to review, ${mark} build.\n\n${passes.join("\n\n")}\n`;
  }
  if (prompt.includes("Write the short, reviewer-facing checklist")) {
    return `# Review checklist\n\nThe ${mark} build.\n\n## Behavior\n\n- Read the diff of the ${mark} build · it can regress [1]\n\n**Exit check:** done.\n`;
  }
  const unit = unitOf(prompt);
  if (!unit || world.nothingToLearn) return "[]";
  return JSON.stringify([
    {
      sectionKey: "review",
      class: "behavior",
      claim: `Every change to ${unit} keeps its contract, ${mark} build`,
      impact: "Callers break without it.",
      action: "Verify the callers.",
      scope: "historical-example",
      confidence: "high",
    },
    {
      sectionKey: "tests",
      claim: `Tests of ${unit} stay next to the code, ${mark} build`,
      scope: "current",
      confidence: "high",
    },
  ]);
}

async function startAi(): Promise<{
  url: string;
  world: World;
  close: () => Promise<void>;
}> {
  const world: World = {
    down: false,
    failing: new Set(),
    generation: "first",
    nothingToLearn: false,
    units: [],
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const prompt = promptOf(body);
      const unit = unitOf(prompt);
      if (unit) world.units.push(unit);
      const failed = world.down || (unit && world.failing.has(unit));
      response.writeHead(failed ? 503 : 200, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify(
          failed
            ? { error: { message: "service unavailable" } }
            : {
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      role: "assistant",
                      content: answer(world, prompt),
                    },
                  },
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
              },
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/api/v1/chat/completions`,
    world,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

// ---- CLI ------------------------------------------------------------------

const CONFIG = {
  auth: "gh" as const,
  ai: "openrouter" as const,
  token: "fake-key",
  lowModel: "fake/model",
  highModel: "fake/model",
};

type Built = {
  world: World;
  harness: CliHarness;
  run: (args: string[]) => Promise<CliResult>;
  /** The kept files' bytes, `undefined` for a file that is not there. */
  files: () => Record<string, Buffer | undefined>;
};

/** An earlier successful `init`, then the low model changes, so the next
 * `sync` finds no extraction unit in the cache. */
async function withBuiltRepo(fn: (built: Built) => Promise<void>) {
  const ai = await startAi();
  const harness = await createCliHarness();
  const configPath = `${harness.home}/config/config.json`;
  const run = (args: string[]) =>
    harness.run({
      args,
      openrouterUrl: ai.url,
      env: {
        CM_GH_SCRIPT: ghScript,
        CM_FAKE_AI: undefined,
        CM_FAKE_REVIEW_FILE: undefined,
      },
    });
  const files = () =>
    Object.fromEntries(
      KEPT_FILES.map((name) => {
        try {
          return [name, readFileSync(`${harness.home}/repos/${REPO}/${name}`)];
        } catch {
          return [name, undefined];
        }
      }),
    );
  try {
    await writeHarnessConfig(configPath, CONFIG);
    const init = await run(["init", REPO]);
    assert.equal(init.code, 0, `the first init failed:\n${init.stderr}`);
    assert.deepEqual(
      [...new Set(ai.world.units)].sort(),
      [...ALL_UNITS].sort(),
    );
    for (const [name, bytes] of Object.entries(files())) {
      assert.ok(bytes, `the first init did not write ${name}`);
    }
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    await writeHarnessConfig(configPath, {
      ...config,
      lowModel: "fake/new-model",
    });
    ai.world.generation = "second";
    ai.world.units = [];
    await fn({ world: ai.world, harness, run, files });
  } finally {
    await harness.cleanup();
    await ai.close();
  }
}

function keptLine(failed: number, total: number): string {
  return `${failed} of ${total} AI extraction units failed, the existing guides were kept`;
}

function assertFailedAndKept(
  result: CliResult,
  before: Record<string, Buffer | undefined>,
  now: Record<string, Buffer | undefined>,
  failed: number,
): void {
  const output = `${result.stdout}${result.stderr}`;
  assert.notEqual(result.code, 0, `sync exited 0:\n${output}`);
  for (const name of KEPT_FILES) {
    assert.ok(now[name], `${name} was removed:\n${output}`);
    assert.ok(now[name]!.equals(before[name]!), `${name} changed:\n${output}`);
  }
  const lines = output
    .split("\n")
    .filter((line) => line.includes(keptLine(failed, ALL_UNITS.length)));
  assert.equal(lines.length, 1, `wanted the line once:\n${output}`);
}

test("sync with every extraction unit failing keeps the earlier files and exits non-zero", async () => {
  await withBuiltRepo(async ({ world, run, files }) => {
    const before = files();
    world.down = true;
    const result = await run(["sync", REPO]);
    assertFailedAndKept(result, before, files(), 4);
  });
});

test("sync --json with failed extraction units says ok false and gives the counts", async () => {
  await withBuiltRepo(async ({ world, run, files }) => {
    const before = files();
    world.failing = new Set(["pr-1", "pr-2"]);
    const result = await run(["sync", REPO, "--json"]);
    assert.notEqual(result.code, 0, `sync exited 0:\n${result.stderr}`);
    const document = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(document.ok, false, result.stdout);
    // The counts are either fields of the document or part of its message.
    const numbers: number[] = [];
    const walk = (value: unknown, key: string): void => {
      if (key === "schemaVersion" || key === "exitCode") return;
      if (typeof value === "number") numbers.push(value);
      else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) walk(v, k);
      }
    };
    walk(document, "");
    assert.ok(
      result.stdout.includes("2 of 4") ||
        (numbers.includes(2) && numbers.includes(4)),
      `no failed and total counts: ${result.stdout}`,
    );
    for (const name of KEPT_FILES) {
      assert.ok(files()[name]?.equals(before[name]!), `${name} changed`);
    }
  });
});

test("one failed unit out of four keeps the guides and exits non-zero", async () => {
  await withBuiltRepo(async ({ world, run, files }) => {
    const before = files();
    world.failing = new Set(["pr-2"]);
    const result = await run(["sync", REPO]);
    assertFailedAndKept(result, before, files(), 1);
  });
});

test("when every unit answers with nothing to learn, the guides are removed and sync exits 0", async () => {
  await withBuiltRepo(async ({ world, run, files }) => {
    world.nothingToLearn = true;
    const result = await run(["sync", REPO]);
    assert.equal(result.code, 0, result.stderr);
    for (const name of GUIDE_FILES) {
      assert.equal(files()[name], undefined, `${name} is still there`);
    }
  });
});

test("when every unit answers with enough signals, the guides are rebuilt and sync exits 0", async () => {
  await withBuiltRepo(async ({ run, files }) => {
    const before = files();
    const result = await run(["sync", REPO]);
    assert.equal(result.code, 0, result.stderr);
    for (const name of GUIDE_FILES) {
      assert.ok(files()[name], `${name} is gone`);
      assert.ok(!files()[name]!.equals(before[name]!), `${name} not rebuilt`);
    }
  });
});

for (const [name, failing] of [
  ["all units", ALL_UNITS],
  ["one unit", ["pr-2"]],
] as const) {
  test(`after a run where ${name} failed, the next sync sends the failed units again and rebuilds the guide`, async () => {
    await withBuiltRepo(async ({ world, run, files }) => {
      const before = files();
      world.failing = new Set(failing);
      const failed = await run(["sync", REPO]);
      assert.notEqual(failed.code, 0, `sync exited 0:\n${failed.stderr}`);
      world.failing = new Set();
      world.units = [];
      const result = await run(["sync", REPO]);
      assert.equal(result.code, 0, result.stderr);
      for (const unit of failing) {
        assert.ok(world.units.includes(unit), `${unit} was not sent again`);
      }
      for (const file of GUIDE_FILES) {
        assert.ok(files()[file], `${file} is gone`);
        assert.ok(!files()[file]!.equals(before[file]!), `${file} not rebuilt`);
      }
    });
  });
}

// ---- dashboard jobs -------------------------------------------------------

registerSetupJobHandler();

async function runJob(command: "init" | "remake") {
  const { id } = enqueueSetup(REPO, command);
  await claimAndRun();
  return getJob(id)!;
}

for (const [label, command] of [
  ["sync", "remake"],
  ["build", "init"],
] as const) {
  test(`a dashboard ${label} job with a failing provider ends failed and the repository keeps its guide`, async () => {
    const ai = await startAi();
    const savedFake = getEnv("CM_FAKE_AI");
    const restore = setEnvFor({
      CM_OPENROUTER_URL: ai.url,
      CM_GH_BIN: process.execPath,
      CM_GH_SCRIPT: ghScript,
    });
    deleteEnv("CM_FAKE_AI");
    try {
      await withDashboard(async (get) => {
        activateRepo(REPO, undefined);
        const first = await runJob("init");
        assert.equal(first.status, "done", `first build: ${first.error}`);
        const guide = () =>
          get(`/repos/${REPO}/knowledge?view=guide&download=1`);
        const before = await guide();
        assert.equal(before.status, 200);
        assert.match(before.html, /first build/);
        const builtAt = getRepo(REPO)?.knowledge_built_at;

        await writeUserConfig({ ...CONFIG, lowModel: "fake/new-model" });
        ai.world.generation = "second";
        ai.world.down = true;
        const job = await runJob(command);
        assert.equal(job.status, "failed", `job ended ${job.status}`);
        assert.ok(
          job.error?.includes(keptLine(4, 4)),
          `job error: ${job.error}`,
        );
        const now = await guide();
        assert.equal(now.status, 200, "the guide is gone from the page");
        assert.equal(now.html, before.html);
        assert.equal(getRepo(REPO)?.knowledge_built_at, builtAt);
      }, CONFIG);
    } finally {
      restore();
      if (savedFake !== undefined) setEnv("CM_FAKE_AI", savedFake);
      await ai.close();
    }
  });
}
