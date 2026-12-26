/** What an extraction answer must look like to count as a result.
 *
 * An object that wraps the list, such as `{"findings":[...]}`, gives no facts.
 * Cached as a result it would be replayed by every later sync, so it is a
 * failed unit: asked again, then dropped, never stored.
 */
import { test } from "node:test";
import { extractAiFacts } from "./synthesis.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { cacheDeletePrefix } from "../store/cache_db.ts";
import type { Source } from "./types.ts";
import type { AiProvider, AiRequest, AiResponse } from "../types.ts";

isolateTestFile();

const CLAIM = {
  sectionKey: "tests",
  claim: "Behavior changes need a matching test.",
  scope: "current",
  confidence: "high",
};

class FixedAnswer implements AiProvider {
  calls = 0;
  text: string;

  constructor(text: string) {
    this.text = text;
  }

  async complete(_request: AiRequest): Promise<AiResponse> {
    this.calls++;
    return {
      text: this.text,
      tokensIn: 1,
      tokensOut: 1,
      model: "fixture",
      provider: "openrouter",
    };
  }
}

const source: Source = {
  repo: { full_name: "acme/shape" },
  commits: [],
  pullRequests: [],
  tree: ["README.md"],
  treeSha: {},
  files: { "README.md": "A fixture repository." },
};

/** Two runs over the same unit, the second one shows what the first cached. */
async function twoRuns(text: string) {
  const repo = `fixture-shape-${crypto.randomUUID()}`;
  const provider = new FixedAnswer(text);
  const options = testOptions({
    repo,
    ai: "openrouter",
    lowModel: "fixture",
    includeCodebase: true,
  });
  try {
    const first = await extractAiFacts(provider, repo, source, options);
    const firstCalls = provider.calls;
    const second = await extractAiFacts(provider, repo, source, options);
    return {
      first,
      second,
      firstCalls,
      secondCalls: provider.calls - firstCalls,
    };
  } finally {
    await cacheDeletePrefix("ai-jobs", `${repo}:`);
  }
}

const wrapped: [string, string][] = [
  ["a list wrapped in an object", JSON.stringify({ findings: [CLAIM] })],
  ["an empty list wrapped in an object", JSON.stringify({ findings: [] })],
  [
    "a fenced object",
    `\`\`\`json\n${JSON.stringify({ findings: [CLAIM] })}\n\`\`\``,
  ],
];

for (const [name, text] of wrapped) {
  test(`${name} is a failed unit and is not cached`, async () => {
    const run = await twoRuns(text);
    if (run.firstCalls !== 3) {
      throw new Error(
        `a failed unit is tried 3 times, this one ${run.firstCalls}`,
      );
    }
    if (run.secondCalls !== 3) {
      throw new Error(
        `the next run must send the unit again, it sent ${run.secondCalls} calls`,
      );
    }
    if (run.first.failed !== 1 || run.second.failed !== 1) {
      throw new Error(
        `failed units: ${run.first.failed} then ${run.second.failed}, expected 1`,
      );
    }
    if (run.first.facts.length || run.second.facts.length) {
      throw new Error(`a failed unit gave ${run.first.facts.length} facts`);
    }
  });
}

test("an empty list is still cached as an empty result", async () => {
  const run = await twoRuns("[]");
  if (run.firstCalls !== 1 || run.secondCalls !== 0) {
    throw new Error(`calls: ${run.firstCalls} then ${run.secondCalls}`);
  }
  if (run.first.failed || run.second.failed) {
    throw new Error("an empty list was counted as a failed unit");
  }
  if (run.first.facts.length || run.second.facts.length) {
    throw new Error("an empty list gave facts");
  }
});

test("a list inside prose is still read and cached", async () => {
  const run = await twoRuns(
    `Here are the facts:\n${JSON.stringify([CLAIM])}\nThat is all.`,
  );
  if (run.firstCalls !== 1 || run.secondCalls !== 0) {
    throw new Error(`calls: ${run.firstCalls} then ${run.secondCalls}`);
  }
  if (run.first.facts.length !== 1 || run.second.facts.length !== 1) {
    throw new Error(
      `facts: ${run.first.facts.length} then ${run.second.facts.length}`,
    );
  }
});
