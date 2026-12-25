import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateOrg, sample, SAMPLE_SIZE } from "./org_estimate.ts";
import {
  orgEstimateJson,
  renderOrgEstimate,
} from "../cli/commands/estimate.ts";
import { parseArgs } from "../cli/args.ts";
import { findCommand } from "../cli/commands/registry.ts";
import type { GitHubClient, Json } from "../types.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const NOW = Date.parse("2026-06-30T00:00:00Z");
const daysAgo = (days: number) =>
  new Date(NOW - days * 86_400_000).toISOString();

type FakeRepo = { name: string; lastPullAt?: string; bytes: number };

/** A fake GitHub with one organisation: the repository listing over GraphQL,
 * 100 a page, and the calls the single-repository probe makes. */
function fakeGitHub(repos: FakeRepo[], broken: string[] = []) {
  const probed = new Set<string>();
  let pages = 0;
  const client: GitHubClient = {
    request: async <T>(endpoint: string): Promise<T> => {
      const match = endpoint.match(/^repos\/(acme\/[^/?]+)/);
      if (match) {
        if (broken.includes(match[1])) throw new Error("boom");
        probed.add(match[1]);
      }
      if (endpoint === "rate_limit") return {} as T;
      if (endpoint.includes("/git/trees/")) return { tree: [] } as T;
      if (endpoint.includes("/commits")) return [] as T;
      return { default_branch: "main" } as T;
    },
    pages: async <T>(): Promise<T[]> => [],
    write: async <T>(_endpoint: string, body: unknown): Promise<T> => {
      const { query, variables } = body as { query: string; variables: Json };
      if (query.includes("organization(login")) {
        pages++;
        const from = Number(variables.after ?? 0);
        const nodes = repos.slice(from, from + 100).map((repo) => ({
          nameWithOwner: repo.name,
          languages: { totalSize: repo.bytes },
          pullRequests: {
            nodes: repo.lastPullAt ? [{ createdAt: repo.lastPullAt }] : [],
          },
        }));
        return {
          data: {
            organization: {
              repositories: {
                pageInfo: {
                  hasNextPage: from + 100 < repos.length,
                  endCursor: String(from + 100),
                },
                nodes,
              },
            },
          },
        } as T;
      }
      // Any other query is refused, so the probe takes its REST path.
      return { errors: [{ message: "not faked" }] } as T;
    },
  };
  return { client, probed, pages: () => pages };
}

/** 608 repositories: 150 had a pull request opened 5 days ago, 100 had one
 * 45 days ago and the rest never had one. */
const many: FakeRepo[] = Array.from({ length: 608 }, (_, i) => ({
  name: `acme/r${String(i).padStart(3, "0")}`,
  bytes: 1_000,
  ...(i < 150
    ? { lastPullAt: daysAgo(5) }
    : i < 250
      ? { lastPullAt: daysAgo(45) }
      : {}),
}));

const options = {
  org: "acme",
  ai: "none",
  ghConcurrent: 4,
  aiConcurrent: 3,
  logTime: false,
  now: NOW,
};

test("608 repositories: the active ones by default, a sample of 20 with its basis", async () => {
  const github = fakeGitHub(many);
  const result = await estimateOrg(github.client, { ...options, all: false });
  assert.equal(github.pages(), 7);
  assert.deepEqual(result.repositories, {
    total: 608,
    active: 150,
    selected: 150,
  });
  assert.equal(result.codeBytes, 150_000);
  assert.equal(result.basis.method, "sample");
  assert.equal(result.basis.repositories.length, SAMPLE_SIZE);
  assert.equal(github.probed.size, SAMPLE_SIZE);
  for (const repo of github.probed) assert.ok(Number(repo.slice(6)) < 150);
  const { mean, lowest, highest } = result.basis;
  assert.ok(mean && lowest && highest);
  assert.equal(result.cost.tokensIn[0], mean.tokensIn[0] * 150);

  const json = JSON.parse(orgEstimateJson(result, 1)) as Json;
  const basis = json.basis as Json;
  for (const key of ["method", "repositories", "mean", "lowest", "highest"]) {
    assert.ok(basis[key], `basis.${key}`);
  }
  for (const key of ["repositories", "codeBytes", "models", "cost"]) {
    assert.ok(json[key] !== undefined, key);
  }
  const text = renderOrgEstimate(result, 1);
  assert.match(text, /608 total, 150 active/);
  assert.match(text, /random sample of 20 of 150 repositories/);
  assert.match(text, /Mean per repository:/);
  assert.match(text, /Lowest: .*\(acme\/r\d{3}\)/);
  assert.match(text, /Highest: .*\(acme\/r\d{3}\)/);
});

test("--all covers every repository", async () => {
  const github = fakeGitHub(many);
  const result = await estimateOrg(github.client, { ...options, all: true });
  assert.deepEqual(result.repositories, {
    total: 608,
    active: 150,
    selected: 608,
  });
  assert.equal(result.codeBytes, 608_000);
  assert.equal(result.basis.repositories.length, SAMPLE_SIZE);
  assert.equal(result.cost.tokensIn[0], result.basis.mean!.tokensIn[0] * 608);
});

test("each repository is read only as far as its cost needs", async () => {
  const github = fakeGitHub(many.slice(0, 1));
  const endpoints: string[] = [];
  const request = github.client.request;
  github.client.request = <T>(endpoint: string): Promise<T> => {
    endpoints.push(endpoint);
    return request<T>(endpoint);
  };
  await estimateOrg(github.client, { ...options, all: false });
  assert.ok(endpoints.includes("repos/acme/r000"));
  for (const endpoint of endpoints) {
    assert.doesNotMatch(endpoint, /commits|git\/trees|rate_limit|\/files/);
  }
});

test("5 repositories: no sampling, each is estimated", async () => {
  const github = fakeGitHub(many.slice(0, 5));
  const result = await estimateOrg(github.client, { ...options, all: false });
  assert.equal(result.basis.method, "each");
  assert.deepEqual(
    result.basis.repositories.map((repo) => repo.repo),
    ["acme/r000", "acme/r001", "acme/r002", "acme/r003", "acme/r004"],
  );
  assert.equal(github.probed.size, 5);
});

test("a repository that cannot be read is named, and the mean stands in for it", async () => {
  const github = fakeGitHub(many.slice(0, 3), ["acme/r001"]);
  const result = await estimateOrg(github.client, { ...options, all: false });
  assert.deepEqual(result.basis.failed, [{ repo: "acme/r001", error: "boom" }]);
  assert.equal(result.basis.repositories.length, 2);
  assert.equal(result.cost.tokensIn[0], result.basis.mean!.tokensIn[0] * 3);
});

test("no active repository costs nothing and probes nothing", async () => {
  const github = fakeGitHub(many.slice(250, 260));
  const result = await estimateOrg(github.client, { ...options, all: false });
  assert.equal(result.repositories.selected, 0);
  assert.equal(result.basis.mean, undefined);
  assert.equal(github.probed.size, 0);
  assert.match(renderOrgEstimate(result, 1), /Estimated init cost: \$0\.0000/);
});

test("a login that is not an organisation is named", async () => {
  const github = fakeGitHub([]);
  github.client.write = async <T>(): Promise<T> =>
    ({
      errors: [{ message: "Could not resolve to an Organization" }],
    }) as T;
  await assert.rejects(
    estimateOrg(github.client, { ...options, all: false }),
    /no organisation acme/,
  );
});

test("--log-time prints how long each phase took", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const github = fakeGitHub(many.slice(0, 3));
  await estimateOrg(github.client, { ...options, all: false, logTime: true });
  const printed = lines.join("\n");
  assert.match(printed, /list repositories · \d+\.\d\ds/);
  assert.match(printed, /estimate repositories · \d+\.\d\ds/);
});

test("a sample holds distinct items", () => {
  const items = Array.from({ length: 100 }, (_, i) => i);
  assert.equal(new Set(sample(items, 20)).size, 20);
});

test("--org is read with a space or with =", async () => {
  for (const args of [["--org", "acme"], ["--org=acme"]]) {
    const parsed = await parseArgs(["estimate", ...args, "--all"]);
    assert.equal(parsed.command, "estimate");
    assert.equal(parsed.org, "acme");
    assert.equal(parsed.all, true);
  }
});

const refused = async (args: string[], message: string) => {
  for (const json of [[], ["--json"]]) {
    await assert.rejects(parseArgs(["estimate", ...args, ...json]), {
      message,
    });
  }
};

test("a missing --org is asked for, not reported as unknown", async () => {
  const message = "estimate needs an organisation: --org <org>";
  for (const args of [[], ["--org"], ["--org="], ["--org", "--all"]]) {
    await refused(args, message);
  }
});

test("a value option without = says how to write it", async () => {
  const flags = findCommand("estimate")!.groups.flatMap((group) => group.flags);
  for (const { name, value } of flags) {
    if (name === "org") continue;
    if (!value) {
      await refused(["--org=acme", `--${name}=x`], `--${name} takes no value`);
      continue;
    }
    const message = `--${name} needs a value after "=": --${name}=<value>`;
    for (const args of [[`--${name}`], [`--${name}`, "x"], [`--${name}=`]]) {
      await refused(["--org", "acme", ...args], message);
    }
  }
});
