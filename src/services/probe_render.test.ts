/** The whole text `renderProbe` prints, plain and colored, for inputs that
 * between them take every branch. The expected text is in
 * `fixtures/probe_render_output.json`. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Estimate } from "../ai/estimate.ts";
import { isolateTestFile } from "../testing/locations.ts";
import type { ProbePlan } from "./probe.ts";
import type { InitOption, ProbeEstimate } from "./probe_estimate.ts";
import { type RenderInput, renderProbe } from "./probe_render.ts";

isolateTestFile();

function option(
  overrides: Partial<InitOption>,
  ai: Partial<Estimate> = {},
  quotaWaitSeconds = 0,
): InitOption {
  return {
    maxPrMonths: 24,
    recommendation: [
      "--include-pull-requests",
      "--max-pr-months=24",
      "--max-commits=3200",
    ],
    command: "",
    pullRequests: 1950,
    commits: 3200,
    ai: {
      extract: 1951,
      synth: 7,
      seconds: [600, 900],
      tokensIn: [1, 2],
      tokensOut: [1, 2],
      basis: "calibration",
      ...ai,
    },
    github: {
      calls: 4300,
      seconds: [1300, 1900],
      callSeconds: 1290,
      quotaWaitSeconds,
      quota: { limit: 5000, remaining: 4800, resetAt: 0 },
    },
    seconds: [3000, 5400],
    bottleneck: "github",
    ...overrides,
  };
}

function plan(analysis: Partial<ProbePlan["analysis"]>): ProbePlan {
  return {
    analysis: {
      includePullRequests: true,
      includePullRequestChanges: true,
      includeCommitHistory: true,
      reasons: [],
      report: {},
      ...analysis,
    },
    recommendation: [],
    command: "",
    report: {},
    pullUpdatedAt: [],
    changeShare: 1,
    reviewSample: [],
    github: { calls: 0, restCalls: 0, graphqlCalls: 0, secondsPerCall: 0.3 },
  };
}

function estimate(overrides: Partial<ProbeEstimate>): ProbeEstimate {
  return {
    recommended: option({}),
    own: { rest: 138, graphql: 162 },
    modelsMissing: false,
    pricesUnavailable: false,
    ...overrides,
  };
}

const review = (usd?: number) => ({
  sampled: 12,
  median: {
    number: 1,
    changedLines: 1200,
    rounds: 2,
    summarized: 1,
    tokensIn: 1,
    tokensOut: 1,
    usd,
  },
  highest: {
    number: 2,
    changedLines: 9000,
    rounds: 5,
    summarized: 3,
    tokensIn: 1,
    tokensOut: 1,
    usd: usd === undefined ? undefined : usd * 4,
  },
});

const cases: Record<string, Omit<RenderInput, "color">> = {
  // Every optional part present, and the faster option fits in 30 minutes.
  full: {
    repo: "acme/big",
    ai: "openrouter",
    plan: plan({
      maxPrMonths: 24,
      maxCommits: 3200,
      maxPullRequestChangeLines: 900,
      reasons: ["first reason", "second reason"],
      report: {
        pullRequests: 6000,
        sampledPullRequests: 72,
        commits: 16000,
        usefulCommits: 12700,
        usefulCommitsEstimated: true,
        sampledCommits: 500,
      },
    }),
    given: { maxPrMonths: 1, maxCommits: 9999 },
    commitWatch: { app: "on", branch: "main" },
    estimate: estimate({
      recommended: option({}, { usd: [1.5, 2.25] }, 1200),
      faster: option(
        {
          maxPrMonths: 6,
          commits: 500,
          recommendation: ["--max-pr-months=6", "--max-commits=500"],
          seconds: [900, 1500],
          bottleneck: "ai",
        },
        { usd: [0.05, 0.09] },
      ),
      review: review(0.04),
    }),
  },
  // No optional part, no window, no quota, no model pair.
  minimal: {
    repo: "acme/small",
    ai: "none",
    plan: plan({}),
    estimate: estimate({
      recommended: option({
        maxPrMonths: undefined,
        commits: 0,
        recommendation: [],
        seconds: [40, 40],
        bottleneck: "github",
        github: {
          calls: 3,
          seconds: [1, 2],
          callSeconds: 1,
          quotaWaitSeconds: 0,
        },
      }),
      modelsMissing: true,
    }),
  },
  // Prices unknown, and the faster option is still over 30 minutes.
  unpriced: {
    repo: "acme/big",
    ai: "openrouter",
    plan: plan({ report: { usefulCommits: 4 } }),
    given: {},
    commitWatch: { app: "off", branch: null },
    estimate: estimate({
      recommended: option({ bottleneck: "close" }),
      faster: option({ maxPrMonths: 3, seconds: [2000, 2400] }),
      review: review(),
      pricesUnavailable: true,
    }),
  },
};

const expected = JSON.parse(
  readFileSync(
    new URL("./fixtures/probe_render_output.json", import.meta.url),
    "utf8",
  ),
) as Record<string, string[]>;

for (const [name, input] of Object.entries(cases)) {
  for (const color of [false, true]) {
    const key = `${name}${color ? " color" : ""}`;
    test(`probe output is pinned line by line: ${key}`, () => {
      const lines = renderProbe({ ...input, color }).split("\n");
      assert.deepEqual(lines, expected[key]);
    });
  }
}
