import { test } from "node:test";
import assert from "node:assert/strict";
import { getPull, type GitHubPull } from "./pull.ts";
import type { GitHubClient } from "../types.ts";

function client(answer: unknown, calls: string[]): GitHubClient {
  return {
    async request<T>(endpoint: string): Promise<T> {
      calls.push(endpoint);
      return answer as T;
    },
    async pages<T>(): Promise<T[]> {
      throw new Error("getPull must not list pages");
    },
  };
}

test("getPull asks for the pull request's path and returns the answer", async () => {
  const answer: GitHubPull = {
    number: 42,
    title: "Fix the parser",
    body: null,
    state: "open",
    user: { login: "octocat" },
    head: { sha: "abc123", ref: "fix", repo: null },
    base: { sha: "def456", ref: "main", repo: { full_name: "acme/widgets" } },
  };
  const calls: string[] = [];
  const pull = await getPull(client(answer, calls), "acme/widgets", 42);
  assert.deepEqual(calls, ["repos/acme/widgets/pulls/42"]);
  assert.equal(pull, answer);
});

test("getPull passes the client's error on unchanged", async () => {
  const failure = new Error("Not Found");
  const failing: GitHubClient = {
    async request<T>(): Promise<T> {
      throw failure;
    },
    async pages<T>(): Promise<T[]> {
      return [];
    },
  };
  await assert.rejects(getPull(failing, "acme/widgets", 7), (error) => {
    assert.equal(error, failure);
    return true;
  });
});
