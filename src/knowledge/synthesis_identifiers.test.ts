/** A model can name a function, a flag or a file that the repository does not
 * have. A claim that quotes such an identifier is invented guidance and is
 * dropped from the extracted facts. A claim whose quoted identifiers are all
 * in the repository is kept. */
import { test } from "node:test";
import { extractAiFacts } from "./synthesis.ts";
import type { Source } from "./types.ts";
import type { AiProvider } from "../types.ts";
import { cacheDeletePrefix } from "../store/cache_db.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";

// The extraction caches answers under the cache directory. Keep it in a temp
// home of this file's own.
isolateTestFile();

const REAL = "Call `parseConfig` before the server reads settings.";
const INVENTED = "Call `bootstrapPlugins` before the server reads settings.";
const MIXED = "Run `parseConfig` and then `warmCaches` on start.";

test("a claim naming an identifier that is not in the source is dropped", async () => {
  const provider: AiProvider = {
    async complete() {
      return {
        text: JSON.stringify(
          [REAL, INVENTED, MIXED].map((claim) => ({
            sectionKey: "identity",
            claim,
            scope: "current",
            confidence: "high",
          })),
        ),
        tokensIn: 1,
        tokensOut: 1,
        model: "fixture",
        provider: "openrouter",
      };
    },
  };
  const repo = `fixture-identifiers-${crypto.randomUUID()}`;
  const source: Source = {
    repo: { full_name: repo, default_branch: "main" },
    tree: ["README.md", "config.ts"],
    treeSha: {},
    files: {
      "README.md": "# Fixture",
      "config.ts": "export function parseConfig() { return {}; }",
    },
    pullRequests: [],
    commits: [],
  };
  try {
    const { facts } = await extractAiFacts(
      provider,
      repo,
      source,
      testOptions({ includeCodebase: true }),
    );
    const claims = facts.map((item) => item.claim);
    if (!claims.includes(REAL)) {
      throw new Error(
        `a supported claim was dropped: ${JSON.stringify(claims)}`,
      );
    }
    for (const claim of [INVENTED, MIXED]) {
      if (claims.includes(claim)) {
        throw new Error(`an invented identifier was kept: ${claim}`);
      }
    }
  } finally {
    await cacheDeletePrefix("ai-jobs", `${repo}:`);
  }
});
