/** The `blocking` field of a JSON finding. The schema asks the model for it,
 * a finding without a boolean one is still read as non-blocking (a P0 blocks
 * anyway), and the review log says how many findings came without it. */
import { test } from "node:test";
import { parseArgs, setCliInteractive } from "../cli/args.ts";
import { isBlocking } from "../review/blocking.ts";
import type {
  AiProvider,
  AiResponse,
  GitHubClient,
  Json,
  Options,
} from "../types.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { withLogSink } from "../util/log.ts";
import { FINDINGS_JSON_SCHEMA } from "./findings_json.ts";
import { reviewPullRequest } from "./reviewer.ts";

isolateTestFile();

class AnswerProvider implements AiProvider {
  #answer: string;

  constructor(answer: string) {
    this.#answer = answer;
  }

  complete(): Promise<AiResponse> {
    return Promise.resolve({
      text: this.#answer,
      tokensIn: 1,
      tokensOut: 1,
      provider: "openrouter",
      model: "test",
    });
  }
}

class FakeClient implements GitHubClient {
  request<T>(): Promise<T> {
    return Promise.resolve({
      number: 1,
      title: "Retry the call",
      body: "Adds a retry.",
      state: "open",
      base: { ref: "main" },
    } as T);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (endpoint.endsWith("/files")) {
      return Promise.resolve([
        {
          filename: "src/app.ts",
          status: "modified",
          additions: 3,
          deletions: 0,
          changes: 3,
          patch: "@@ -1,1 +1,4 @@\n const a = 1;\n+one();\n+two();\n+three();",
        },
      ] as Json[] as T[]);
    }
    return Promise.resolve([] as T[]);
  }
}

function finding(
  severity: string,
  title: string,
  line: number,
  blocking?: unknown,
): Record<string, unknown> {
  return {
    severity,
    ...(blocking === undefined ? {} : { blocking }),
    path: "src/app.ts",
    lineFrom: line,
    lineTo: line,
    title,
    body: `${title}.`,
  };
}

/** One pull request review whose model answer holds `findings`. Returns every
 * line the review logged, by any route, and which titled findings block. */
async function review(
  findings: Record<string, unknown>[],
): Promise<{ lines: string[]; blocks: boolean[] }> {
  const dir = tempDirSync();
  const saved = {
    config: getEnv("CM_CONFIG_PATH"),
    repos: getEnv("CM_REPOS_DIR"),
  };
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
  await writeTextFile(
    `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
    "Review small changes.",
  );
  setCliInteractive(false);
  const lines: string[] = [];
  const consoleMethods = ["log", "info", "warn", "error"] as const;
  const originals = consoleMethods.map((name) => console[name]);
  try {
    const options: Options = {
      ...(await parseArgs([
        "review",
        "acme/widgets",
        "--token=test",
        "--low-model=low/model",
        "--high-model=test/model",
      ])),
      useCodegraph: false,
      prNumber: 1,
    };
    for (const name of consoleMethods) {
      console[name] = (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      };
    }
    const outcome = await withLogSink(
      (_phase, message) => lines.push(message),
      () =>
        reviewPullRequest(
          new FakeClient(),
          options,
          undefined,
          undefined,
          new AnswerProvider(JSON.stringify({ findings })),
          (message) => lines.push(message),
        ),
    );
    const read = outcome.structured?.findings ?? [];
    if (read.length !== findings.length) {
      throw new Error(`findings read: ${JSON.stringify(read)}`);
    }
    return {
      lines,
      blocks: read.map((item) =>
        isBlocking("model", {
          severity: item.severity,
          blocked: item.blocking,
          text: item.heading,
        }),
      ),
    };
  } finally {
    consoleMethods.forEach((name, index) => {
      console[name] = originals[index]!;
    });
    setCliInteractive(true);
    if (saved.config === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", saved.config);
    if (saved.repos === undefined) deleteEnv("CM_REPOS_DIR");
    else setEnv("CM_REPOS_DIR", saved.repos);
  }
}

/** The lines about the missing field. The wording is free, so a line is
 * recognized by naming both the field and "blocking". */
function countLines(lines: string[]): string[] {
  return lines.filter(
    (line) => /\bblocking\b/i.test(line) && /\bfield\b/i.test(line),
  );
}

function expectCount(lines: string[], count: number): void {
  const found = countLines(lines);
  if (found.length !== 1) {
    throw new Error(
      `expected one line about the blocking field, got ${found.length}: ${JSON.stringify(lines)}`,
    );
  }
  if (!new RegExp(`(?<![\\w.])${count}(?![\\w.])`).test(found[0]!)) {
    throw new Error(`expected a count of ${count}: ${found[0]}`);
  }
}

function expectBlocks(blocks: boolean[], expected: boolean[]): void {
  if (JSON.stringify(blocks) !== JSON.stringify(expected)) {
    throw new Error(
      `blocking: ${JSON.stringify(blocks)}, expected ${JSON.stringify(expected)}`,
    );
  }
}

test("the findings schema requires blocking", () => {
  const schema = FINDINGS_JSON_SCHEMA as {
    json_schema: {
      schema: {
        properties: { findings: { items: { required: string[] } } };
      };
    };
  };
  const { required } = schema.json_schema.schema.properties.findings.items;
  if (!required.includes("blocking")) {
    throw new Error(`required: ${JSON.stringify(required)}`);
  }
});

test("a P1 without blocking does not block and is counted", async () => {
  const { lines, blocks } = await review([
    finding("P1", "The first call is unchecked", 2),
    finding("P2", "The second call is unchecked", 3, true),
  ]);
  expectBlocks(blocks, [false, true]);
  expectCount(lines, 1);
});

test("an answer where every finding has blocking logs no count", async () => {
  const { lines, blocks } = await review([
    finding("P1", "The first call is unchecked", 2, false),
    finding("P2", "The second call is unchecked", 3, true),
  ]);
  expectBlocks(blocks, [false, true]);
  const found = countLines(lines);
  if (found.length !== 0) {
    throw new Error(`unexpected line: ${JSON.stringify(found)}`);
  }
});

test("blocking given as a string is read as non-blocking and counted", async () => {
  const { lines, blocks } = await review([
    finding("P1", "The first call is unchecked", 2, "true"),
    finding("P2", "The second call is unchecked", 3),
    finding("P2", "The third call is unchecked", 4, false),
  ]);
  expectBlocks(blocks, [false, false, false]);
  expectCount(lines, 2);
});

test("a P0 without blocking still blocks, and is counted", async () => {
  const { lines, blocks } = await review([
    finding("P0", "The first call drops the data", 2),
  ]);
  expectBlocks(blocks, [true]);
  expectCount(lines, 1);
});
