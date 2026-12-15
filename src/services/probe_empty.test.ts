import { test } from "node:test";
import { probePlan } from "./probe.ts";
import type { GitHubClient, Json } from "../types.ts";

const emptyError = () =>
  Object.assign(new Error("GitHub API 409: Git Repository is empty."), {
    status: 409,
  });

function fakeClient(commits: Json[] | "empty" | "broken"): GitHubClient {
  return {
    request: async <T>(endpoint: string): Promise<T> => {
      if (endpoint.includes("/git/trees/")) {
        if (commits === "empty") throw emptyError();
        return { tree: [{ type: "blob", path: "index.ts" }] } as T;
      }
      if (endpoint === "rate_limit") {
        return {
          resources: { core: { limit: 5000, remaining: 4000, reset: 1 } },
        } as T;
      }
      return {
        default_branch: "main",
        created_at: "2026-12-01T00:00:00Z",
        has_issues: true,
      } as T;
    },
    pages: async <T>(endpoint: string): Promise<T[]> => {
      if (!endpoint.includes("/commits")) return [];
      if (commits === "empty") throw emptyError();
      if (commits === "broken") {
        throw Object.assign(new Error("GitHub API 500"), { status: 500 });
      }
      return commits as T[];
    },
    write: async <T>(): Promise<T> =>
      ({ data: { total: { issueCount: 0, nodes: [] } } }) as T,
  };
}

test("a repository with no commits probes to an empty history and says so", async () => {
  const plan = await probePlan(fakeClient("empty"), "o/empty", {
    ghConcurrent: 2,
  });
  if (plan.analysis.report.commits !== 0) {
    throw new Error(`commits ${plan.analysis.report.commits}`);
  }
  if (plan.recommendation.includes("--include-commit-history")) {
    throw new Error("commit history recommended for an empty repository");
  }
  if (!plan.analysis.reasons.some((reason) => /no commits yet/.test(reason))) {
    throw new Error(`reasons ${JSON.stringify(plan.analysis.reasons)}`);
  }
});

test("a repository with one commit probes without a commit-history source", async () => {
  const plan = await probePlan(
    fakeClient([{ commit: { message: "initial commit" }, parents: [] }]),
    "o/one",
    { ghConcurrent: 2 },
  );
  if (plan.analysis.report.commits !== 1) {
    throw new Error(`commits ${plan.analysis.report.commits}`);
  }
  if (plan.recommendation.includes("--include-commit-history")) {
    throw new Error("commit history recommended for one commit");
  }
  if (!plan.analysis.reasons.some((reason) => /1 commit\)/.test(reason))) {
    throw new Error(`reasons ${JSON.stringify(plan.analysis.reasons)}`);
  }
});

test("a commit listing that fails for another reason still fails the probe", async () => {
  let failed = false;
  try {
    await probePlan(fakeClient("broken"), "o/broken", { ghConcurrent: 2 });
  } catch {
    failed = true;
  }
  if (!failed) throw new Error("a 500 on the commit listing was swallowed");
});
