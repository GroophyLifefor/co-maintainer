import { test } from "node:test";
import { readProbeCommits } from "./probe_commits.ts";
import { analyzeProbe } from "../knowledge/probe.ts";
import type { GitHubClient, Json } from "../types.ts";

const META = { default_branch: "main", full_name: "acme/big" };

/** A history of `count` commits, newest first, every `mergeEvery`th a merge.
 * From `shiftAt` on, commits are not conventional, so the ratios change. */
function history(count: number, mergeEvery = 4, shiftAt = Infinity): Json[] {
  return Array.from({ length: count }, (_, index) => ({
    sha: `sha${index}`,
    parents: index % mergeEvery === 0 ? [{}, {}] : [{}],
    commit: {
      message: index >= shiftAt ? `update ${index}` : `fix: change ${index}`,
    },
  }));
}

function fakeClient(all: Json[], total: number | "no-graphql" = all.length) {
  const calls = { pages: 0, requests: 0, graphql: 0 };
  const client: GitHubClient = {
    request: async <T>(endpoint: string): Promise<T> => {
      calls.requests++;
      const page = Number(/&page=(\d+)/.exec(endpoint)?.[1] ?? 1);
      return all.slice((page - 1) * 100, page * 100) as T;
    },
    pages: async <T>(): Promise<T[]> => {
      calls.pages++;
      return all as T[];
    },
    ...(total === "no-graphql"
      ? {}
      : {
          write: async <T>(): Promise<T> => {
            calls.graphql++;
            return {
              data: {
                repository: {
                  ref: { target: { history: { totalCount: total } } },
                },
              },
            } as T;
          },
        }),
  };
  return { client, calls };
}

test("a history above the cap is not paged to the end and keeps its true total", async () => {
  const all = history(16_000);
  const { client, calls } = fakeClient(all);
  const read = await readProbeCommits(client, "acme/big", META, () => {});
  if (read.total !== 16_000) throw new Error(`total ${read.total}`);
  if (read.commits.length > 3_000) {
    throw new Error(`read ${read.commits.length} commits`);
  }
  if (calls.pages !== 0 || calls.graphql !== 1) {
    throw new Error(`pages ${calls.pages} graphql ${calls.graphql}`);
  }
});

test("reading stops once a later window differs from the newest", async () => {
  const all = history(16_000, 4, 1_000);
  const { client, calls } = fakeClient(all);
  const read = await readProbeCommits(client, "acme/big", META, () => {});
  if (read.commits.length !== 1_100) {
    throw new Error(`read ${read.commits.length} commits`);
  }
  if (calls.requests !== 11) throw new Error(`requests ${calls.requests}`);
});

test("the recommended window of a partly read history matches the full read", async () => {
  const all = history(16_000, 4, 1_000);
  const { client } = fakeClient(all);
  const read = await readProbeCommits(client, "acme/big", META, () => {});
  const partial = analyzeProbe(
    META,
    { total: 0, byYear: new Map() },
    [],
    read.commits,
    read.total,
  );
  const full = analyzeProbe(META, { total: 0, byYear: new Map() }, [], all);
  if (partial.maxCommits !== full.maxCommits || full.maxCommits !== 1_000) {
    throw new Error(`windows ${partial.maxCommits} ${full.maxCommits}`);
  }
  if (partial.report.commits !== 16_000) {
    throw new Error(`commits ${partial.report.commits}`);
  }
  // One merge in four: 12,000 non-merge commits, estimated from the sample.
  if (partial.report.usefulCommits !== 12_000) {
    throw new Error(`useful ${partial.report.usefulCommits}`);
  }
  if (partial.report.usefulCommitsEstimated !== true) {
    throw new Error("the estimate was not labelled");
  }
  if ("usefulCommitsEstimated" in full.report) {
    throw new Error("an exact count was labelled an estimate");
  }
});

test("a history within the cap is read whole, as before", async () => {
  const all = history(2_500);
  const { client, calls } = fakeClient(all);
  const read = await readProbeCommits(client, "acme/big", META, () => {});
  if (read.commits.length !== 2_500 || read.total !== 2_500) {
    throw new Error(`read ${read.commits.length} of ${read.total}`);
  }
  if (calls.pages !== 1 || calls.requests !== 0) {
    throw new Error(`pages ${calls.pages} requests ${calls.requests}`);
  }
});

test("without GraphQL the whole history is read", async () => {
  const all = history(4_000);
  const { client, calls } = fakeClient(all, "no-graphql");
  const read = await readProbeCommits(client, "acme/big", META, () => {});
  if (read.commits.length !== 4_000 || read.total !== 4_000) {
    throw new Error(`read ${read.commits.length} of ${read.total}`);
  }
  if (calls.pages !== 1) throw new Error(`pages ${calls.pages}`);
});

test("a history stable through the cap reads exactly the cap", async () => {
  const all = history(16_000);
  const { client } = fakeClient(all);
  const read = await readProbeCommits(client, "acme/big", META, () => {}, 500);
  if (read.commits.length !== 500) throw new Error(`${read.commits.length}`);
});

test("a skewed history keeps the exact total and labels the rest an estimate", async () => {
  // The newest 3,000 commits have no merge, the older 13,000 merge every 2nd.
  const all = history(16_000, 2).map((commit, index) =>
    index < 3_000 ? { ...commit, parents: [{}] } : commit,
  );
  const { client, calls } = fakeClient(all);
  const read = await readProbeCommits(client, "acme/big", META, () => {});
  if (read.commits.length !== 3_000 || read.total !== 16_000) {
    throw new Error(`read ${read.commits.length} of ${read.total}`);
  }
  if (calls.pages !== 0) throw new Error("the whole history was paged");
  const partial = analyzeProbe(
    META,
    { total: 0, byYear: new Map() },
    [],
    read.commits,
    read.total,
  );
  const full = analyzeProbe(META, { total: 0, byYear: new Map() }, [], all);
  // The sample cannot see the older merges: the estimate differs from the
  // exact count, and the report says it is an estimate.
  if (partial.report.commits !== 16_000 || full.report.commits !== 16_000) {
    throw new Error("the total is not exact");
  }
  if (partial.report.usefulCommits === full.report.usefulCommits) {
    throw new Error("the skewed fixture did not skew the estimate");
  }
  if (
    partial.report.usefulCommitsEstimated !== true ||
    partial.report.sampledCommits !== 3_000
  ) {
    throw new Error("the estimate was not labelled with its sample size");
  }
  if ("usefulCommitsEstimated" in full.report) {
    throw new Error("an exact count was labelled an estimate");
  }
});
