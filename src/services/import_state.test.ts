/** `import-state`: the serverless CI state branch in the server store. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAiProvider } from "../ai/fake.ts";
import { runImportState } from "../cli/commands/import_state.ts";
import { renderPr } from "../server/pages/pr.ts";
import { prDetail } from "./dashboard.ts";
import { CliError, EXIT_RUNTIME } from "../errors.ts";
import { GitHubHttpError } from "../github/client.ts";
import { splitDiffPatches } from "../local/git_parse.ts";
import { nextPullState } from "../local/serverless.ts";
import { reposDir } from "../config.ts";
import { mkdir } from "../util/runtime.ts";
import { loadGuides } from "../review/guides.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { listFindingsForPr } from "../store/findings.ts";
import { getJob, insertJob } from "../store/jobs.ts";
import { getRepo, registerCliRepo } from "../store/repos.ts";
import { latestPostedReview } from "../store/reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { offlineEnv } from "../testing/offline_env.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import type { GitHubClient, Json } from "../types.ts";
import { importState } from "./import_state.ts";
import { runReviewJob } from "./review.ts";

isolateTestFile();

const REPO = "acme/widgets";
const BUILT_AT = "2027-01-02T03:04:05.000Z";
/** As GitHub's API gives it: no newline after the last line. */
const PATCH = "@@ -0,0 +1,2 @@\n+const a = 1\n+const b = a / 0";

/** The same change as serverless CI reads it, from `git diff`. */
const LOCAL_PATCH = splitDiffPatches(
  `diff --git a/src/app.ts b/src/app.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/app.ts\n${PATCH}\n`,
).get("src/app.ts")!;

async function withStore(fn: () => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_REPOS_DIR", "CM_CONFIG_PATH"];
  const originals = names.map((name) => getEnv(name));
  const dir = tempDirSync();
  let offline: ReturnType<typeof offlineEnv> | undefined;
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    setEnv("CM_REPOS_DIR", `${dir}/repos`);
    setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
    offline = offlineEnv(dir);
    await openAppDb();
    await fn();
    assert.deepEqual(offline.fetched, [], "the test used the network");
  } finally {
    await runEvery([
      closeAppDb,
      () => offline?.restore(),
      ...names.map((name, i) => () => {
        const original = originals[i];
        if (original === undefined) deleteEnv(name);
        else setEnv(name, original);
      }),
      () => removePath(dir, { recursive: true }),
    ]);
  }
}

/** Runs each cleanup step, also after one before it failed. */
async function runEvery(steps: (() => unknown)[]): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "test cleanup failed");
  }
}

const RULES = JSON.stringify({
  schemaVersion: 1,
  builtAt: BUILT_AT,
  rules: {},
});

function stored(id: string, title: string, state: "open" | "closed") {
  return {
    id,
    path: "src/app.ts",
    lineFrom: 2,
    lineTo: 2,
    title,
    bodyMd: `${title} body`,
    anchorText: "const b = a / 0",
    severity: "P1",
    firstSeenReviewId: null,
    state,
  };
}

/** The state as a serverless review writes it. */
const STATE = nextPullState({
  headSha: "head0",
  guideBuiltAt: BUILT_AT,
  files: [
    {
      path: "src/app.ts",
      previousPath: null,
      status: "added",
      binary: false,
      additions: 2,
      deletions: 0,
      patch: LOCAL_PATCH,
    },
  ],
  visiblePaths: ["src/app.ts"],
  resolved: [
    stored("F1", "Division by zero", "open"),
    stored("F2", "Missing check", "closed"),
  ] as never,
});

const BRANCH: Record<string, string> = {
  "PR_REVIEW_GUIDE.md": "# guide\nKeep helpers honest.\n",
  "RULES.json": RULES,
  "reviews/pr-1.json": JSON.stringify(STATE),
  "reviews/pr-2.json": "{ cut short",
};

/** GitHub with the branch's files, or without the branch. */
function github(branch: Record<string, string> | null): GitHubClient {
  const files = Object.entries(branch ?? {});
  return {
    request<T>(endpoint: string): Promise<T> {
      if (endpoint === `repos/${REPO}`) return Promise.resolve({} as T);
      if (branch) {
        if (endpoint.includes("/git/ref/")) return Promise.resolve({} as T);
        if (endpoint.includes("/git/trees/")) {
          return Promise.resolve({
            tree: files.map(([path, text], i) => ({
              path,
              type: "blob",
              sha: String(i),
              size: text.length,
            })),
          } as T);
        }
        const sha = /\/git\/blobs\/(\d+)$/.exec(endpoint)?.[1];
        if (sha !== undefined) {
          return Promise.resolve({
            encoding: "base64",
            content: Buffer.from(files[Number(sha)]![1]).toString("base64"),
          } as T);
        }
      }
      return Promise.reject(new GitHubHttpError(404, "Not Found"));
    },
    pages: () => Promise.reject(new Error("unexpected")),
  };
}

test("import writes rules, guides and finding state to the store", async () => {
  await withStore(async () => {
    const result = await importState(github(BRANCH), REPO);
    assert.deepEqual(result, {
      guides: ["PR_REVIEW_GUIDE.md", "RULES.json"],
      keptNewerGuides: false,
      imported: [1],
      skipped: [],
      unreadable: ["reviews/pr-2.json"],
    });
    const guides = await loadGuides(REPO);
    assert.match(guides.shortGuide, /Keep helpers honest/);
    assert.equal(guides.rules?.builtAt, BUILT_AT);
    assert.equal(guides.guideBuiltAt, BUILT_AT);
    assert.equal(getRepo(REPO)?.auto_review, 0);
    assert.equal(latestPostedReview(REPO, 1)?.head_sha, "head0");
    assert.deepEqual(
      listFindingsForPr(REPO, 1)
        .map((row) => [row.title, row.state])
        .sort(),
      [
        ["Division by zero", "open"],
        ["Missing check", "closed"],
      ],
    );
    // A second run adds nothing.
    assert.deepEqual((await importState(github(BRANCH), REPO)).skipped, [1]);
    assert.equal(listFindingsForPr(REPO, 1).length, 2);
  });
});

test("an imported round on the pull request page links to no log", async () => {
  await withStore(async () => {
    await importState(github(BRANCH), REPO);
    const page = await renderPr("admin", REPO, prDetail(REPO, 1)).text();
    assert.match(page, /Round 1<\/span><span class="sub">No log</);
    assert.doesNotMatch(page, /\/activity\/import-state/);
  });
});

/** A server review of the pull request, on a head the branch has not seen. */
async function serverReview(
  patch: string,
): Promise<{ posted: string; asked: string }> {
  const posted: string[] = [];
  const client: GitHubClient = {
    request<T>(endpoint: string): Promise<T> {
      if (endpoint.endsWith("/pulls/1")) {
        return Promise.resolve({
          title: "Change",
          body: "",
          state: "open",
          head: { sha: "head1" },
          base: { sha: "base1", ref: "main" },
        } as T);
      }
      // The imported repository starts with Smart, which reads the changes
      // since the imported round: the file did not change between the two.
      if (endpoint.endsWith("/compare/head0...head1")) {
        return Promise.resolve({ status: "ahead", files: [] } as T);
      }
      return Promise.reject(new Error(`unexpected request ${endpoint}`));
    },
    pages<T>(endpoint: string): Promise<T[]> {
      const files: Json[] = [
        { filename: "src/app.ts", status: "added", additions: 2, patch },
      ];
      return Promise.resolve((endpoint.endsWith("/files") ? files : []) as T[]);
    },
    write<T>(_endpoint: string, body: unknown): Promise<T> {
      posted.push(String((body as Json).body ?? ""));
      return Promise.resolve({ id: 5 } as T);
    },
    createCheckRun: <T>() => Promise.resolve({ id: 9 } as T),
    updateCheckRun: <T>() => Promise.resolve({ id: 9 } as T),
  };
  insertJob({
    id: "job",
    type: "review",
    repo: REPO,
    prNumber: 1,
    args: { trigger: "synchronize" },
  });
  const model = new FakeAiProvider('{"findings":[]}');
  const asked: string[] = [];
  await runReviewJob(getJob("job")!, () => {}, client, {
    complete: (request) => {
      asked.push(JSON.stringify(request));
      return model.complete(request);
    },
  });
  return { posted: posted.join("\n"), asked: asked.join("\n") };
}

test("a repository added by importing state starts with Smart", async () => {
  await withStore(async () => {
    await importState(github(BRANCH), REPO);
    assert.equal(getRepo(REPO)?.review_scope, "smart");
  });
});

test("the first server review labels an imported open finding still open", async () => {
  await withStore(async () => {
    await importState(github(BRANCH), REPO);
    const { posted, asked } = await serverReview(PATCH);
    assert.match(posted, /still open/i);
    assert.match(posted, /Division by zero/);
    // The branch keeps a hash of the patch, and the server has to see that
    // this file is the one reviewed there.
    assert.match(asked, /file unchanged since the last review/);
    assert.equal(latestPostedReview(REPO, 1)?.open_count, 1);
    assert.equal(latestPostedReview(REPO, 1)?.round, 2);
  });
});

test("newer server guides keep the imported findings", async () => {
  const later = "2027-02-01T00:00:00.000Z";
  // Built before the import, or by an init that finished after it.
  for (const when of ["before", "after"] as const) {
    await withStore(async () => {
      const build = async () => {
        await mkdir(`${reposDir()}/${REPO}`, { recursive: true });
        await writeTextFile(
          `${reposDir()}/${REPO}/PR_REVIEW_GUIDE.md`,
          "# server guide\n",
        );
        registerCliRepo(REPO);
        getAppDb()
          .prepare(`UPDATE repos SET knowledge_built_at = ?`)
          .run(later);
      };
      if (when === "before") await build();
      const result = await importState(github(BRANCH), REPO);
      assert.equal(result.keptNewerGuides, when === "before");
      if (when === "after") await build();
      const { posted, asked } = await serverReview(PATCH);
      assert.match(posted, /still open/i, when);
      assert.match(posted, /Division by zero/, when);
      assert.equal(latestPostedReview(REPO, 1)?.open_count, 1);
      // The new guides have not judged this file, so it is scanned again.
      assert.doesNotMatch(asked, /UNCHANGED SINCE LAST REVIEW/);
    });
  }
});

test("no state branch stops with the message and exit code 3", async () => {
  await withStore(async () => {
    await assert.rejects(
      runImportState([REPO], github(null)),
      (error: unknown) =>
        error instanceof CliError &&
        error.message === "No co-maintainer-state branch in acme/widgets." &&
        error.exitCode === EXIT_RUNTIME &&
        EXIT_RUNTIME === 3,
    );
    assert.equal(getRepo(REPO), undefined);
  });
});

test("no state branch reads the same through gh", async () => {
  await withStore(async () => {
    const client: GitHubClient = {
      ...github(null),
      request<T>(endpoint: string): Promise<T> {
        if (endpoint === `repos/${REPO}`) return Promise.resolve({} as T);
        // What the gh client throws for a 404.
        return Promise.reject(
          new CliError("repo_not_found", `${REPO} was not found.`),
        );
      },
    };
    await assert.rejects(importState(client, REPO), {
      message: "No co-maintainer-state branch in acme/widgets.",
    });
  });
});

test("an oversized guide stops the import before anything is written", async () => {
  await withStore(async () => {
    const branch = { "PR_REVIEW_GUIDE.md": "x".repeat(4 * 1024 * 1024 + 1) };
    await assert.rejects(
      importState(github(branch), REPO),
      /PR_REVIEW_GUIDE\.md is larger than 4 MiB/,
    );
    assert.equal(getRepo(REPO), undefined);
  });
});

test("pull files too large or too many together are not downloaded", async () => {
  const cases = [
    { count: 17, size: 4 * 1024 * 1024, message: /larger than 64 MiB/ },
    { count: 5001, size: 1, message: /more than 5000 pull request files/ },
    // Too large to read one by one, and still counted.
    {
      count: 5001,
      size: 1024 ** 3,
      message: /more than 5000 pull request files/,
    },
  ];
  for (const { count, size, message } of cases) {
    await withStore(async () => {
      const client: GitHubClient = {
        ...github({}),
        request<T>(endpoint: string): Promise<T> {
          assert.doesNotMatch(endpoint, /\/git\/blobs\//);
          if (!endpoint.includes("/git/trees/")) {
            return Promise.resolve({} as T);
          }
          const tree = Array.from({ length: count }, (_, i) => ({
            path: `reviews/pr-${i + 1}.json`,
            type: "blob",
            sha: String(i),
            size,
          }));
          return Promise.resolve({ tree } as T);
        },
      };
      await assert.rejects(importState(client, REPO), message);
      assert.equal(getRepo(REPO), undefined);
    });
  }
});
