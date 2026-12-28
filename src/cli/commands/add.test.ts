import assert from "node:assert/strict";
import { test } from "node:test";
import { runAdd, type AddDeps } from "./add.ts";
import { parseArgs } from "../args.ts";
import { writeUserConfig } from "../../config.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { listJobs, listQueuedInits } from "../../store/jobs.ts";
import { deactivateRepo, listActiveRepos } from "../../store/repos.ts";
import type { GitHubClient, Json } from "../../types.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();

/** Two active repositories, the second the busier one, one quiet and one that
 * never had a pull request. */
const REPOS: { name: string; pulls: number[] }[] = [
  { name: "acme/api", pulls: [2] },
  { name: "acme/web", pulls: [1, 3, 40] },
  { name: "acme/old", pulls: [45] },
  { name: "acme/empty", pulls: [] },
];

const client: GitHubClient = {
  request: async <T>(endpoint: string): Promise<T> => {
    if (endpoint.includes("/git/trees/")) return { tree: [] } as T;
    if (endpoint.includes("/commits")) return [] as T;
    return { default_branch: "main" } as T;
  },
  pages: async <T>(): Promise<T[]> => [],
  write: async <T>(_endpoint: string, body: unknown): Promise<T> => {
    const { query } = body as { query: string; variables: Json };
    if (!query.includes("organization(login")) {
      return { errors: [{ message: "not faked" }] } as T;
    }
    return {
      data: {
        organization: {
          repositories: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: REPOS.map((repo) => ({
              nameWithOwner: repo.name,
              languages: { totalSize: 1_000 },
              pullRequests: {
                nodes: repo.pulls.map((days) => ({ createdAt: daysAgo(days) })),
              },
            })),
          },
        },
      },
    } as T;
  },
};

await writeUserConfig({
  ai: "openrouter",
  token: "key",
  lowModel: "low/model",
  highModel: "high/model",
});

/** An empty app.db, then one `add --org acme` with what it printed. */
async function add(
  flags: string[],
  answer?: boolean,
): Promise<{ output: string; questions: string[] }> {
  const options = await parseArgs(["add", "--org", "acme", ...flags]);
  const lines: string[] = [];
  const questions: string[] = [];
  const deps: AddDeps = {
    client,
    confirm: async (question) => {
      questions.push(question);
      if (answer === undefined) throw new Error("asked");
      return answer;
    },
  };
  const original = console.log;
  console.log = (...parts: unknown[]) => lines.push(parts.join(" "));
  try {
    await runAdd(options, deps);
  } finally {
    console.log = original;
  }
  return { output: lines.join("\n"), questions };
}

async function stored<T>(read: () => T): Promise<T> {
  await openAppDb();
  try {
    return read();
  } finally {
    await closeAppDb();
  }
}

const addedNames = () =>
  stored(() => listActiveRepos().map((repo) => repo.full_name));
const queuedInits = () =>
  stored(() => listQueuedInits().map((job) => job.repo));

test("answering no adds nothing", async () => {
  const { output, questions } = await add([], false);
  assert.deepEqual(questions, ["Add 2 and queue their init?"]);
  assert.match(output, /Nothing was added/);
  assert.deepEqual(await addedNames(), []);
  assert.deepEqual(await stored(() => listJobs({})), []);
});

test("by default only the active repositories are estimated and added, --yes without asking", async () => {
  const { output, questions } = await add(["--yes"]);
  assert.deepEqual(questions, []);
  assert.match(output, /Active repositories:\n  acme\/api\n  acme\/web\n\n/);
  assert.match(output, /4 total, 2 active/);
  assert.match(output, /Selected: 2 \(active repositories/);
  assert.match(output, /low low\/model, high high\/model/);
  assert.match(output, /Added 2, skipped 0 already added, queued 2 init/);
  assert.deepEqual(await addedNames(), ["acme/api", "acme/web"]);
  // The busier repository starts first.
  assert.deepEqual(await queuedInits(), ["acme/web", "acme/api"]);
});

test("a repository added with `add --org` starts with Smart", async () => {
  const scopes = await stored(() =>
    listActiveRepos().map((repo) => repo.review_scope),
  );
  assert.deepEqual(scopes, ["smart", "smart"]);
});

test("--all adds every repository and counts the ones already added", async () => {
  const { output, questions } = await add(["--all"], true);
  assert.deepEqual(questions, ["Add 2 and queue their init?"]);
  assert.match(output, /Selected: 4 \(every repository\)/);
  assert.match(output, /acme\/api \(already added\)/);
  assert.match(output, /The estimate includes 2 already added/);
  assert.match(output, /Added 2, skipped 2 already added, queued 2 init/);
  assert.equal((await addedNames()).length, 4);
  assert.equal((await queuedInits()).length, 4);
});

test("with nothing left to add it does not ask", async () => {
  const { output, questions } = await add(["--all"]);
  assert.deepEqual(questions, []);
  assert.match(output, /Added 0, skipped 4 already added, queued 0 init/);
  assert.equal((await queuedInits()).length, 4);
});

test("a repository that was removed is added again", async () => {
  await stored(() => deactivateRepo("acme/api"));
  const { output } = await add(["--yes"]);
  assert.match(output, /Added 1, skipped 1 already added, queued 1 init/);
  assert.equal((await addedNames()).length, 4);
});

test("while serve holds app.db the inits are still queued", async (t) => {
  const { writeFileSync, rmSync } = await import("node:fs");
  const { appDbPath } = await import("../../store/app_db.ts");
  const lock = `${appDbPath()}.lock`;
  await stored(() => deactivateRepo("acme/web"));
  writeFileSync(lock, String(process.ppid));
  t.after(() => rmSync(lock, { force: true }));
  const { output } = await add(["--yes"]);
  assert.match(output, /Added 1, skipped 1 already added, queued 1 init/);
});

test("add takes no AI flags and needs an organisation", async () => {
  await assert.rejects(parseArgs(["add"]), {
    message: "add needs an organisation: --org <org>",
  });
  await assert.rejects(
    parseArgs(["add", "--org", "acme", "--low-model=x"]),
    /Unknown option: --low-model/,
  );
  await assert.rejects(parseArgs(["estimate", "--org", "acme", "--yes"]), {
    message: /Unknown option: --yes/,
  });
});

test("with no AI provider it stops before anything is read or added", async () => {
  await writeUserConfig({ ai: undefined });
  await assert.rejects(add(["--yes"]), /need an AI provider/);
});
