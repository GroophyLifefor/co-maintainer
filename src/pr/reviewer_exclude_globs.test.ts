/** `review --exclude=GLOB` and the saved `reviewExcludeGlobs`, end to end: a
 * matching file reaches no AI request, in a pull request review and in the
 * local and remote workspace review. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isCliInteractive, parseArgs, setCliInteractive } from "../cli/args.ts";
import { writeRepoConfig } from "../config.ts";
import type { Revision } from "../review/revision.ts";
import type {
  AiProvider,
  AiRequest,
  AiResponse,
  GitHubClient,
  Json,
  Options,
} from "../types.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { reviewPullRequest, reviewWorkspaceRevision } from "./reviewer.ts";

const SNAPSHOT = "drizzle/meta/0001_snapshot.json";
const MARKER = "generatedSnapshotMarker";
const PATCH = (marker: string) =>
  `@@ -1,1 +1,2 @@\n const a = 1,\n+${marker}()`;

class RecordingProvider implements AiProvider {
  requests: AiRequest[] = [];

  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(structuredClone(request));
    return Promise.resolve({
      text: JSON.stringify({ findings: [] }),
      tokensIn: 1,
      tokensOut: 1,
      provider: "openrouter",
      model: "test",
    });
  }
}

class FakeClient implements GitHubClient {
  request<T>(): Promise<T> {
    return Promise.resolve({
      number: 1,
      title: "Add a column",
      body: "",
      state: "open",
      base: { ref: "main" },
    } as T);
  }

  pages<T>(endpoint: string): Promise<T[]> {
    if (!endpoint.endsWith("/files")) return Promise.resolve([] as T[]);
    return Promise.resolve([
      {
        filename: "src/app.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: PATCH("keptMarker"),
      },
      {
        filename: SNAPSHOT,
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: PATCH(MARKER),
      },
    ] as Json[] as T[]);
  }
}

function revision(): Revision {
  const file = (path: string, marker: string) => ({
    path,
    previousPath: null,
    status: "modified" as const,
    binary: false,
    additions: 1,
    deletions: 0,
    patch: PATCH(marker),
  });
  return {
    title: "",
    description: "",
    baseLabel: "main",
    producer: "local",
    files: [file("src/app.ts", "keptMarker"), file(SNAPSHOT, MARKER)],
  };
}

type Setup = { saved?: string[]; run?: string[] };

async function withRepo(
  setup: Setup,
  fn: (options: Options) => Promise<AiRequest[]>,
): Promise<AiRequest[]> {
  const dir = tempDirSync();
  const saved = {
    config: getEnv("CM_CONFIG_PATH"),
    repos: getEnv("CM_REPOS_DIR"),
    interactive: isCliInteractive(),
  };
  try {
    setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
    setEnv("CM_REPOS_DIR", `${dir}/repos`);
    await mkdirPath(`${dir}/repos/acme/widgets`, { recursive: true });
    await writeTextFile(
      `${dir}/repos/acme/widgets/PR_REVIEW_GUIDE.md`,
      "Review small changes.",
    );
    if (setup.saved) {
      await writeRepoConfig("acme/widgets", {
        reviewExcludeGlobs: setup.saved,
      });
    }
    setCliInteractive(false);
    const options: Options = {
      ...(await parseArgs([
        "review",
        "acme/widgets",
        "1",
        "--token=test",
        "--low-model=low/model",
        "--high-model=test/model",
      ])),
      useCodegraph: false,
      reviewExcludeGlobs: setup.run,
    };
    return await fn(options);
  } finally {
    setCliInteractive(saved.interactive);
    for (const [name, value] of [
      ["CM_CONFIG_PATH", saved.config],
      ["CM_REPOS_DIR", saved.repos],
    ] as const) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    await removePath(dir, { recursive: true }).catch(() => {});
  }
}

const sentOf = (requests: AiRequest[]) =>
  requests.map((request) => JSON.stringify(request)).join("\n");

async function pullRequest(setup: Setup) {
  let outcome: Awaited<ReturnType<typeof reviewPullRequest>> | undefined;
  const requests = await withRepo(setup, async (options) => {
    const provider = new RecordingProvider();
    outcome = await reviewPullRequest(
      new FakeClient(),
      options,
      undefined,
      undefined,
      provider,
    );
    return provider.requests;
  });
  return { requests, outcome: outcome! };
}

async function workspace(setup: Setup) {
  return withRepo(setup, async (options) => {
    const provider = new RecordingProvider();
    await reviewWorkspaceRevision(
      revision(),
      options,
      "abc123",
      undefined,
      provider,
    );
    return provider.requests;
  });
}

const GLOB = "**/drizzle/meta/*.json";

test("PR review: --exclude keeps the snapshot out of every request", async () => {
  const { requests, outcome } = await pullRequest({ run: [GLOB] });
  const sent = sentOf(requests);
  assert.ok(requests.length > 0);
  assert.ok(!sent.includes(SNAPSHOT));
  assert.ok(!sent.includes(MARKER));
  assert.ok(sent.includes("keptMarker"));
  assert.deepEqual(outcome.excluded, { count: 1, pattern: GLOB });
});

test("PR review (serve): the saved glob list applies without a flag", async () => {
  const { requests } = await pullRequest({ saved: [GLOB] });
  assert.ok(!sentOf(requests).includes(MARKER));
});

test("PR review: without a glob the snapshot is reviewed", async () => {
  const { requests, outcome } = await pullRequest({});
  assert.ok(sentOf(requests).includes(MARKER));
  assert.equal(outcome.excluded, undefined);
});

test("local and remote workspace review: --exclude keeps the snapshot out", async () => {
  const sent = sentOf(await workspace({ run: [GLOB] }));
  assert.ok(!sent.includes(SNAPSHOT));
  assert.ok(!sent.includes(MARKER));
  assert.ok(sent.includes("keptMarker"));
  assert.ok(sent.includes("EXCLUDED BY THE REPOSITORY: 1 changed file"));
});

test("workspace review (serve push review): the saved list applies", async () => {
  const sent = sentOf(await workspace({ saved: [GLOB] }));
  assert.ok(!sent.includes(MARKER));
});

test("workspace review: without a glob the snapshot is reviewed", async () => {
  assert.ok(sentOf(await workspace({})).includes(MARKER));
});
