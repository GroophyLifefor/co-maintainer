/** One whole extraction: the requests it sends, and the facts, counts and
 * progress lines it gives back for linked and unlinked pull requests, the
 * repository files, a failed unit and dropped claims. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { extractAiFacts, extractPrompt, extractRequest } from "./synthesis.ts";
import { testOptions } from "../testing/helpers.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { cacheDeletePrefix } from "../store/cache_db.ts";
import { withLogSink } from "../util/log.ts";
import type { PullRequest, Source } from "./types.ts";
import type { AiProvider, AiRequest } from "../types.ts";

isolateTestFile();

const URL = "https://github.com/acme/steps/pull/1#discussion_r1";

function pullRequest(number: number): PullRequest {
  return {
    number,
    title: `Change ${number}`,
    body: "",
    state: "closed",
    merged: true,
    updatedAt: "2026-12-01T00:00:00Z",
    headSha: "abc",
    additions: 1,
    deletions: 0,
    labels: [],
    comments: [],
    reviewComments: [],
    reviews: [],
    changedFiles: ["config.ts"],
    diff: "",
  };
}

const linked: PullRequest = {
  ...pullRequest(1),
  reviewComments: ["Reload the settings too."],
  reviewCommentUrls: [URL],
};
// 11 pull requests and the repository files: 12 units.
const pullRequests = [
  linked,
  ...Array.from({ length: 10 }, (_, i) => pullRequest(i + 2)),
];

const source: Source = {
  repo: { full_name: "acme/steps" },
  commits: [],
  pullRequests,
  tree: ["README.md", "config.ts"],
  treeSha: {},
  files: {
    "README.md": "# Fixture",
    "config.ts": "export function parseConfig() {}",
  },
};

function finding(claim: string, location: string) {
  return {
    sectionKey: "review",
    claim,
    location,
    impact: "Settings go stale.",
    action: "Reload them.",
    sources: ["r1", "r9"],
  };
}

const REVIEW = [
  finding("Reload after a change.", "config.ts:3"),
  finding("Validate before a save.", "src/missing.ts:4"),
  finding("Call `bootstrapPlugins` first.", ""),
  finding("Edit `src/missing.ts` too.", ""),
];
const FILES = [
  { sectionKey: "identity", claim: "`parseConfig` reads the settings." },
  { sectionKey: "title-body", claim: "Titles are short." },
];

function fact(
  sectionKey: string,
  claim: string,
  evidence: string,
  scope: string,
  origin: string,
) {
  const slug = claim
    .toLowerCase()
    .replaceAll(/\W+/g, "-")
    .replace(/^-|-$/g, "");
  return {
    id: `${sectionKey}:${slug}`,
    sectionKey,
    claim,
    evidence: [evidence],
    weight: 1,
    scope,
    confidence: "medium",
    status: "active",
    origin,
  };
}

function reviewFact(claim: string, location?: string) {
  return {
    ...fact("review", claim, "PR #1", "historical-example", "pull-request"),
    class: "general",
    ...(location ? { location } : {}),
    impact: "Settings go stale.",
    action: "Reload them.",
    links: [{ pr: 1, url: URL }],
  };
}

/** The request as the provider gets it from the queue. */
function queued(prompt: string): AiRequest {
  return { ...extractRequest(prompt), callerRetries: true };
}

async function extract(flags: Parameters<typeof testOptions>[0]) {
  const repo = `fixture-steps-${crypto.randomUUID()}`;
  const requests = new Map<string, AiRequest>();
  const provider: AiProvider = {
    async complete(request) {
      requests.set(request.prompt, request);
      let text = "[]";
      if (request.prompt.includes("FILES:\n")) text = JSON.stringify(FILES);
      else if (request.prompt.includes('"number":1,')) {
        text = JSON.stringify(REVIEW);
      } else if (request.prompt.includes('"number":11,')) text = "no list";
      return {
        text,
        tokensIn: 1,
        tokensOut: 1,
        model: "fixture",
        provider: "openrouter",
      };
    },
  };
  const progress: string[] = [];
  try {
    const result = await withLogSink(
      (_, message) => {
        if (message.startsWith("extract units")) progress.push(message);
      },
      () => extractAiFacts(provider, repo, source, testOptions(flags)),
    );
    return { result, requests: [...requests.values()], progress };
  } finally {
    await cacheDeletePrefix("ai-jobs", `${repo}:`);
  }
}

test("a whole extraction sends the same requests and gives the same result", async () => {
  const { result, requests, progress } = await extract({
    includePullRequests: true,
    includeCodebase: true,
  });
  assert.deepStrictEqual(
    requests.slice(0, -1),
    pullRequests.map((pr) => queued(extractPrompt(pr))),
  );
  const files = requests.at(-1) as AiRequest;
  assert.deepStrictEqual(files, queued(files.prompt));
  assert.equal(
    createHash("sha256").update(files.prompt).digest("hex"),
    "f8f314ee2cbadd9096accfd58261a73b3b22cad45cd06a7819a4a095549c354c",
  );
  assert.deepStrictEqual(result, {
    facts: [
      reviewFact("Reload after a change.", "config.ts:3"),
      { ...reviewFact("Validate before a save."), location: undefined },
      fact(
        "identity",
        "`parseConfig` reads the settings.",
        "repository files",
        "current",
        "repository",
      ),
    ],
    units: 12,
    failed: 1,
    droppedClaims: 2,
  });
  // The 11th unit failed, so its progress line is not written.
  assert.deepStrictEqual(progress, [
    "extract units 1/12",
    "extract units 12/12",
  ]);
});

test("without pull requests or codebase nothing is asked", async () => {
  const { result, requests, progress } = await extract({
    includePullRequests: false,
    includeCodebase: false,
    includeHowRepoWorks: false,
  });
  assert.deepStrictEqual(requests, []);
  assert.deepStrictEqual(result, {
    facts: [],
    units: 0,
    failed: 0,
    droppedClaims: 0,
  });
  assert.deepStrictEqual(progress, []);
});
