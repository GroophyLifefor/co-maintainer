/** Pins everything `probePlan` does, in one ordered trace: requests, progress
 * lines, timing labels and the plan it returns. */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { probePlan } from "./probe.ts";
import { withLogSink } from "../util/log.ts";
import type { GitHubClient, Json } from "../types.ts";

const FIXTURE = new URL("./fixtures/probe_plan_exchange.json", import.meta.url);

type Scenario = {
  /** No `write`: the listing and the history come from REST alone. */
  restOnly?: boolean;
  costOnly?: boolean;
  /** Old and large enough that every limit flag is recommended. */
  large?: boolean;
  /** Endpoints containing any of these fail. */
  fail?: string[];
};

const PULLS = [1, 2, 3, 4].map((number) => ({
  number,
  additions: number * 100,
  deletions: number,
  draft: number === 3,
  updated_at: `2026-1${2 - (number % 2)}-0${number}T00:00:00Z`,
  user: { login: number === 4 ? "dep[bot]" : "ann", type: "User" },
}));

const node = (pull: (typeof PULLS)[number]) => ({
  number: pull.number,
  additions: pull.additions,
  deletions: pull.deletions,
  isDraft: pull.draft,
  updatedAt: pull.updated_at,
  author: { login: pull.user.login, __typename: "User" },
});

const COMMITS = Array.from({ length: 12 }, (_, i) => ({
  sha: `c${i}`,
  commit: { message: `fix: thing ${i}` },
  parents: [{ sha: "p" }],
}));

const MANY_PULLS = Array.from({ length: 12 }, (_, i) => ({
  ...PULLS[0]!,
  number: i + 1,
  additions: i === 11 ? 5_000 : 150,
}));

// The newest 300 follow the convention, the older ones do not.
const MANY_COMMITS = Array.from({ length: 400 }, (_, i) => ({
  sha: `c${i}`,
  commit: { message: i < 300 ? `fix: thing ${i}` : `thing ${i}` },
  parents: [{ sha: "p" }],
}));

function fakeClient(scenario: Scenario, trace: string[]): GitHubClient {
  const check = (endpoint: string) => {
    if (scenario.fail?.some((part) => endpoint.includes(part))) {
      throw Object.assign(new Error(`failed ${endpoint}`), { status: 500 });
    }
  };
  const client: GitHubClient = {
    request: async <T>(endpoint: string): Promise<T> => {
      trace.push(`request ${endpoint}`);
      check(endpoint);
      if (endpoint === "rate_limit") {
        return {
          resources: { core: { limit: 5000, remaining: 4000, reset: 1 } },
        } as T;
      }
      if (endpoint.includes("/git/trees/")) {
        return {
          tree: ["AGENTS.md", "package.json", "src/index.ts"].map((path) => ({
            type: "blob",
            path,
          })),
        } as T;
      }
      const number = /\/pulls\/(\d+)$/.exec(endpoint)?.[1];
      if (number) return PULLS[Number(number) - 1] as T;
      return {
        full_name: "o/repo",
        default_branch: "dev",
        created_at: scenario.large
          ? "2020-03-01T00:00:00Z"
          : "2025-03-01T00:00:00Z",
        has_issues: true,
      } as T;
    },
    pages: async <T>(endpoint: string): Promise<T[]> => {
      trace.push(`pages ${endpoint}`);
      check(endpoint);
      if (endpoint.includes("/releases")) {
        return [{ published_at: "2026-11-01T00:00:00Z" }] as T[];
      }
      if (endpoint.includes("/files")) {
        return [{ changes: 7, patch: "@@ +x" }] as T[];
      }
      if (endpoint.includes("/commits")) {
        return (scenario.large ? MANY_COMMITS : COMMITS) as T[];
      }
      return PULLS as T[];
    },
  };
  if (scenario.restOnly) return client;
  client.write = async <T>(endpoint: string, body: unknown): Promise<T> => {
    const { query } = body as { query: string };
    // The whole body, so the variables and the order of fields are pinned.
    trace.push(`write ${endpoint} ${JSON.stringify(body)}`);
    if (query.includes("totalCount")) {
      return {
        data: {
          repository: {
            ref: {
              target: { history: { totalCount: scenario.large ? 400 : 40 } },
            },
          },
        },
      } as T;
    }
    if (scenario.large) {
      const data: Json = {
        total: { issueCount: 700, nodes: MANY_PULLS.map(node) },
      };
      for (let year = 2020; year <= 2026; year++) {
        data[`y${year}`] = { issueCount: 100, nodes: [] };
      }
      return { data } as T;
    }
    const data: Json = {
      total: { issueCount: 4, nodes: PULLS.map(node) },
      y2025: { issueCount: 0, nodes: [] },
      y2026: { issueCount: 4, nodes: PULLS.slice(0, 2).map(node) },
    };
    for (const months of [3, 6, 12, 24]) data[`m${months}`] = { issueCount: 4 };
    return { data } as T;
  };
  return client;
}

async function run(scenario: Scenario) {
  const trace: string[] = [];
  const outcome = await withLogSink(
    (phase, message) =>
      trace.push(`${phase} ${message.replace(/\d+\.\d\ds$/, "Ns")}`),
    async () => {
      try {
        const plan = await probePlan(fakeClient(scenario, trace), "o/repo", {
          ghConcurrent: 1,
          logTime: true,
          log: (message) => trace.push(`say ${message}`),
          costOnly: scenario.costOnly,
        });
        const { secondsPerCall, ...github } = plan.github;
        assert.ok(secondsPerCall >= 0);
        // Serialized here so the order of keys is pinned too.
        return { plan: JSON.stringify({ ...plan, github }) };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },
  );
  return { trace, ...outcome };
}

const SCENARIOS: Record<string, Scenario> = {
  graphql: {},
  limits: { large: true },
  costOnly: { costOnly: true },
  rest: { restOnly: true },
  optionalReadsFail: {
    restOnly: true,
    fail: ["/releases", "/pulls/2", "/git/trees/", "rate_limit"],
  },
  metadataFails: { fail: ["repos/o/repo"] },
  commitsFail: { fail: ["/commits"] },
};

test("probePlan keeps its requests, lines, timings and plan", async (t) => {
  mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-12-15T12:00:00Z"),
  });
  t.after(() => mock.timers.reset());
  const actual: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    actual[name] = await run(scenario);
  }
  assert.deepEqual(actual, JSON.parse(readFileSync(FIXTURE, "utf8")));
});
