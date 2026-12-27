/** A list that holds no claim at all is not a fact list, so it is not cached. */
import { test } from "node:test";
import { extractAiFacts } from "./synthesis.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { cacheDeletePrefix } from "../store/cache_db.ts";
import type { AiProvider, AiResponse } from "../types.ts";

isolateTestFile();

test("a list of plain strings is a failed unit", async () => {
  const repo = `fixture-fact-list-${crypto.randomUUID()}`;
  const provider: AiProvider = {
    complete: async (): Promise<AiResponse> => ({
      text: '["tests matter"]',
      tokensIn: 1,
      tokensOut: 1,
      model: "fixture",
      provider: "openrouter",
    }),
  };
  try {
    const result = await extractAiFacts(
      provider,
      repo,
      {
        repo: { full_name: "acme/shape" },
        commits: [],
        pullRequests: [],
        tree: ["README.md"],
        treeSha: {},
        files: { "README.md": "A fixture repository." },
      },
      testOptions({
        repo,
        ai: "openrouter",
        lowModel: "fixture",
        includeCodebase: true,
      }),
    );
    if (result.failed !== 1) {
      throw new Error(`expected 1 failed unit, got ${result.failed}`);
    }
  } finally {
    await cacheDeletePrefix("ai-jobs", `${repo}:`);
  }
});
