/** Pins everything one `prepareReviewDiff` call does: the returned value, the
 * tool's answers, the model calls, the usage and report calls, and their
 * order. Long strings are stored as a digest. Run with `UPDATE_EXPECTED=1`
 * to rewrite the expected file. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { AiRequest, AiResponse } from "../types.ts";
import type { DiffFile } from "./diff_plan.ts";
import { prepareReviewDiff, type PrepareDiffInput } from "./review_diff.ts";

const expectedFile = new URL(
  "./review_diff_steps.expected.json",
  import.meta.url,
);

function file(path: string, lines: number, width = 20): DiffFile {
  const body = Array.from(
    { length: lines },
    (_, i) => `+${String(i).padEnd(width - 1, "x")}`,
  );
  return {
    path,
    previousPath: null,
    status: "modified",
    additions: lines,
    deletions: 0,
    changes: lines,
    patch: `@@ -0,0 +1,${lines} @@\n${body.join("\n")}`,
  };
}

const withheld: DiffFile = {
  ...file("w.lock", 900),
  patch: "",
  empty: "withheld",
};

const big = Array.from({ length: 6 }, (_, i) => file(`big${i}.ts`, 501));

type Case = {
  files: DiffFile[];
  /** The summary of one path. An `Error` rejects the call. */
  answer?: (path: string) => string | Error;
  /** The call that fails: building the provider, `usage` or `report`. */
  broken?: "provider" | "usage" | "report";
  over?: Partial<PrepareDiffInput>;
};

const cases: Record<string, Case> = {
  noFiles: { files: [] },
  allFit: {
    files: [file("b.ts", 3), file("a.ts", 2)],
    over: { unchangedPaths: ["old.ts"] },
  },
  onlyWithheld: { files: [withheld] },
  partial: {
    files: [file("p.ts", 400, 40), file("small.ts", 2), withheld],
    over: { readDiffMaxChars: 500, concurrency: 1 },
  },
  summarized: { files: [file("b.ts", 600), file("a.ts", 501)] },
  failedAndEmptySummaries: {
    files: [file("z.ts", 700, 40), file("e.ts", 501), file("a.ts", 501)],
    answer: (path) =>
      path === "z.ts" ? new Error("no") : path === "e.ts" ? "  " : "Rows.",
  },
  providerCannotBeBuilt: {
    files: [file("b.ts", 501), file("a.ts", 501)],
    broken: "provider",
  },
  usageFails: { files: [file("a.ts", 501)], broken: "usage" },
  reportFails: { files: [file("a.ts", 501)], broken: "report" },
  longSummariesDrop: { files: big, answer: () => "y".repeat(79_000) },
  droppedWithoutTools: {
    files: big,
    answer: () => "y".repeat(79_000),
    over: { tools: false, catchesUp: false },
  },
  droppedRestored: { files: big, answer: () => "y".repeat(60_000) },
  failedThenDropped: {
    files: [file("a.ts", 501), file("z.ts", 700, 40)],
    answer: () => new Error("no"),
    over: { limits: { diff: 15_000, filePatch: 12_000 } },
  },
  repositoryLimits: {
    files: [file("a.ts", 100), file("b.ts", 100)],
    over: { limits: { diff: 2_000, filePatch: 500 } },
  },
};

function digest(value: string): string {
  if (value.length <= 200) return value;
  const hash = createHash("sha256").update(value).digest("hex");
  return `${value.length} chars ${hash}`;
}

async function observe(item: Case): Promise<unknown> {
  const calls: unknown[] = [];
  const input: PrepareDiffInput = {
    files: structuredClone(item.files),
    tools: true,
    catchesUp: true,
    concurrency: 2,
    readDiffMaxChars: 20_000,
    summaryProvider: () => {
      calls.push("summaryProvider");
      if (item.broken === "provider") throw new Error("No low model.");
      return {
        async complete(request: AiRequest): Promise<AiResponse> {
          calls.push({ complete: request });
          const path = /`([^`]+)`/.exec(request.prompt)?.[1] ?? "";
          const text = item.answer ? item.answer(path) : "It adds rows.";
          if (text instanceof Error) throw text;
          return {
            text,
            tokensIn: 1,
            tokensOut: 1,
            cost: 0,
            model: "low",
            provider: "openrouter",
          };
        },
      };
    },
    usage: async (response) => {
      calls.push({ usage: response.text });
      if (item.broken === "usage") throw new Error("usage not saved");
    },
    report: (message) => {
      calls.push({ report: message });
      if (item.broken === "report" && message.startsWith("summarized")) {
        throw new Error("the log is closed");
      }
    },
    ...item.over,
  };
  const { tools, ...prepared } = await prepareReviewDiff(input);
  const answers: unknown[] = [];
  for (const tool of tools) {
    for (const path of [...input.files.map((f) => f.path), "missing.ts"]) {
      answers.push(await tool.run({ path }));
      answers.push(await tool.run({ path, offset: 3, limit: 2 }));
    }
  }
  const seen = {
    prepared,
    tools: tools.map(({ name, tool }) => ({ name, tool })),
    answers,
    calls,
  };
  return JSON.parse(
    JSON.stringify(seen, (_, value) =>
      typeof value === "string" ? digest(value) : value,
    ),
  );
}

for (const [name, item] of Object.entries(cases)) {
  test(`prepareReviewDiff: ${name}`, async () => {
    const seen = await observe(item);
    const stored = (): Record<string, unknown> => {
      try {
        return JSON.parse(readFileSync(expectedFile, "utf8"));
      } catch {
        return {};
      }
    };
    if (process.env.UPDATE_EXPECTED) {
      const next = { ...stored(), [name]: seen };
      writeFileSync(expectedFile, `${JSON.stringify(next, null, 2)}\n`);
    }
    assert.deepStrictEqual(seen, stored()[name]);
  });
}
