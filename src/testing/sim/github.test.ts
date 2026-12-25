/** The simulated GitHub on its own: pull requests as real branches, what git
 * computes for them, and the writes it records. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { hasWriteAccess } from "../../github/write_access.ts";
import type { GitHubClient } from "../../types.ts";
import { daysAgo, type RouteRequest } from "./github.ts";
import { SAMPLE_REPO, SAMPLE_REPO_NAME } from "./sample_repo.ts";
import { createWorld } from "./world.ts";

const world = createWorld();
after(() => world.dispose());
const repo = world.createRepo(SAMPLE_REPO_NAME, SAMPLE_REPO);
const github = world.github;

type Json = Record<string, any>;

/** A call as the PAT client makes it, with the world's token unless another
 * is given. `null` sends none. */
function call(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = world.secrets.pat,
): { status: number; body: Json } {
  const request: RouteRequest = {
    method,
    url: new URL(`https://api.github.com/${path}`),
    body: body ?? null,
    via: "fetch",
    step: "test",
    ...(token ? { token } : {}),
  };
  const result = github.route(request);
  assert.ok(result, `no route for ${method} ${path}`);
  return result as { status: number; body: Json };
}

const BASE = `repos/${SAMPLE_REPO_NAME}`;

test("a pull request is a real branch, and its files come from git", () => {
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Clamp below zero",
    body: "Fixes the clamp.",
    author: "alice",
    files: {
      "src/math.ts": SAMPLE_REPO["src/math.ts"]!.replace("a + b", "b + a"),
      "src/new.ts": "export const x = 1;\n",
      "src/format.ts": null,
    },
  });
  const head = world.git(repo, ["rev-parse", pull.headRef]).toString().trim();
  assert.equal(head, pull.headSha);
  assert.equal(
    world.git(repo, ["rev-parse", "refs/pull/1/head"]).toString().trim(),
    pull.headSha,
  );

  const json = call("GET", `${BASE}/pulls/1`).body;
  assert.equal(json.title, "Clamp below zero");
  assert.equal(json.user.login, "alice");
  assert.equal(json.head.sha, pull.headSha);
  assert.equal(json.head.repo.full_name, SAMPLE_REPO_NAME);
  assert.equal(json.changed_files, 3);

  const files = call("GET", `${BASE}/pulls/1/files`).body as Json[];
  const byName = Object.fromEntries(files.map((file) => [file.filename, file]));
  assert.equal(byName["src/math.ts"].status, "modified");
  assert.match(
    byName["src/math.ts"].patch,
    /^@@ .*\n[\s\S]*\+  return b \+ a;/,
  );
  assert.equal(byName["src/new.ts"].status, "added");
  assert.equal(byName["src/format.ts"].status, "removed");
});

test("push, force-push, merge and close move the pull request like GitHub", () => {
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Two steps",
    files: { "a.txt": "one\n" },
  });
  const first = pull.headSha;
  const second = github.push(pull, { "b.txt": "two\n" });
  assert.equal(pull.headSha, second);
  assert.equal(call("GET", `${BASE}/pulls/${pull.number}`).body.commits, 2);

  const rewritten = github.forcePush(pull, { "c.txt": "three\n" });
  // `--is-ancestor` exits 1 when it is not, which `git` reports as a throw.
  assert.throws(
    () => world.git(repo, ["merge-base", "--is-ancestor", first, rewritten]),
    "the old head is still an ancestor",
  );
  const files = (
    call("GET", `${BASE}/pulls/${pull.number}/files`).body as Json[]
  ).map((file) => file.filename);
  assert.deepEqual(files, ["c.txt"]);

  const merge = github.merge(pull);
  const json = call("GET", `${BASE}/pulls/${pull.number}`).body;
  assert.equal(json.state, "closed");
  assert.equal(json.merged, true);
  assert.equal(json.merge_commit_sha, merge);
  const main = world.git(repo, ["rev-parse", "main"]).toString().trim();
  assert.equal(main, merge);
  // A merged pull request keeps its files and diff, as on GitHub.
  const merged = (
    call("GET", `${BASE}/pulls/${pull.number}/files`).body as Json[]
  ).map((file) => file.filename);
  assert.deepEqual(merged, ["c.txt"]);
  assert.equal(json.additions, 1);

  const other = github.openPull(SAMPLE_REPO_NAME, {
    title: "Closed",
    files: { "d.txt": "d\n" },
  });
  github.close(other);
  const open = (call("GET", `${BASE}/pulls?state=open`).body as Json[]).map(
    (row) => row.number,
  );
  assert.ok(!open.includes(other.number) && !open.includes(pull.number));
});

test("a fork's head lives only under refs/pull", () => {
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "From a fork",
    author: "mallory",
    fork: true,
    files: { "f.txt": "fork\n" },
  });
  const json = call("GET", `${BASE}/pulls/${pull.number}`).body;
  assert.equal(json.head.repo.full_name, "mallory/sample");
  assert.equal(json.head.repo.fork, true);
  const branches = world
    .git(repo, ["branch", "--list", pull.headRef])
    .toString();
  assert.equal(branches, "");
});

test("comments, reviews and check runs are listed and created, every write in order", () => {
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Talk",
    files: { "src/math.ts": "export const add = 1;\n" },
  });
  const n = pull.number;
  const before = github.writes.length;
  // An installation token this GitHub minted is the App.
  const bot = "ghs_test";
  github.tokens.add(bot);

  const comment = call(
    "POST",
    `${BASE}/issues/${n}/comments`,
    { body: "hello" },
    bot,
  );
  assert.equal(comment.status, 201);
  assert.equal(comment.body.user.type, "Bot");
  const edited = call("PATCH", `${BASE}/issues/comments/${comment.body.id}`, {
    body: "hello again",
  });
  assert.equal(edited.body.body, "hello again");

  const review = call(
    "POST",
    `${BASE}/pulls/${n}/reviews`,
    {
      event: "COMMENT",
      body: "summary",
      comments: [
        { path: "src/math.ts", line: 1, side: "RIGHT", body: "inline" },
      ],
    },
    bot,
  );
  assert.equal(review.body.state, "COMMENTED");
  const inline = call("GET", `${BASE}/pulls/${n}/comments`).body as Json[];
  assert.equal(inline.length, 1);
  assert.equal(inline[0]!.pull_request_review_id, review.body.id);
  assert.equal(inline[0]!.commit_id, pull.headSha);

  const reply = call(
    "POST",
    `${BASE}/pulls/${n}/comments/${inline[0]!.id}/replies`,
    {
      body: "a reply",
    },
  );
  assert.equal(reply.body.in_reply_to_id, inline[0]!.id);
  assert.equal(reply.body.path, "src/math.ts");

  const run = call(
    "POST",
    `${BASE}/check-runs`,
    { name: "co-maintainer", head_sha: pull.headSha, status: "in_progress" },
    bot,
  );
  call(
    "PATCH",
    `${BASE}/check-runs/${run.body.id}`,
    { conclusion: "success", output: { title: "done", summary: "ok" } },
    bot,
  );
  const runs = call("GET", `${BASE}/commits/${pull.headSha}/check-runs`).body;
  assert.equal(runs.check_runs[0].status, "completed");
  assert.equal(runs.check_runs[0].conclusion, "success");

  const writes = github.writes
    .slice(before)
    .map(
      (write) =>
        `${write.seq - before} ${write.method} ${write.path.replace(BASE, "")}`,
    );
  assert.deepEqual(writes, [
    `1 POST /issues/${n}/comments`,
    `2 PATCH /issues/comments/${comment.body.id}`,
    `3 POST /pulls/${n}/reviews`,
    `4 POST /pulls/${n}/comments/${inline[0]!.id}/replies`,
    "5 POST /check-runs",
    `6 PATCH /check-runs/${run.body.id}`,
  ]);
  assert.equal(github.writesTo(/check-runs/).length, 2);
});

test("commits and compare are what git says", () => {
  const { before, after } = github.commitToDefault(SAMPLE_REPO_NAME, {
    "src/extra.ts": "export const extra = true;\n",
  });
  const compare = call("GET", `${BASE}/compare/${before}...${after}`).body;
  assert.equal(compare.status, "ahead");
  assert.equal(compare.total_commits, 1);
  assert.deepEqual(
    (compare.files as Json[]).map((file) => file.filename),
    ["src/extra.ts"],
  );
  const commits = call("GET", `${BASE}/commits?sha=main&per_page=1`)
    .body as Json[];
  assert.equal(commits.length, 1);
  assert.equal(commits[0]!.sha, after);
  const tree = call("GET", `${BASE}/git/trees/main?recursive=1`).body;
  assert.ok(
    (tree.tree as Json[]).some((entry) => entry.path === "src/extra.ts"),
  );
  const content = call("GET", `${BASE}/contents/src/extra.ts?ref=main`).body;
  assert.equal(
    Buffer.from(content.content, "base64").toString(),
    "export const extra = true;\n",
  );
});

test("a missing resource is a 404 GitHub answers, an unknown route is no answer", () => {
  assert.equal(call("GET", `${BASE}/pulls/999`).status, 404);
  assert.equal(call("GET", `${BASE}/contents/nope.ts`).status, 404);
  const unknown = github.route({
    method: "GET",
    url: new URL(`https://api.github.com/${BASE}/deployments`),
    body: null,
    via: "fetch",
    step: "test",
  });
  assert.equal(unknown, undefined);
  // A repository GitHub does not have is a 404 GitHub answers, on any route
  // the simulation knows.
  assert.equal(call("GET", "repos/nobody/nothing").status, 404);
  assert.equal(call("GET", "repos/nobody/nothing/pulls/1/files").status, 404);
  const unknownOnMissing = github.route({
    method: "GET",
    url: new URL("https://api.github.com/repos/nobody/nothing/deployments"),
    body: null,
    via: "fetch",
    step: "test",
  });
  assert.equal(unknownOnMissing, undefined);
});

async function appJwt(appId = world.secrets.appId): Promise<string> {
  const { importAppPrivateKey, signAppJwt } =
    await import("../../github/jwt.ts");
  return signAppJwt(
    appId,
    await importAppPrivateKey(world.secrets.appPrivateKey),
  );
}

test("the App installation and its token", async () => {
  const jwt = await appJwt();
  const installations = call("GET", "app/installations", null, jwt)
    .body as unknown as Json[];
  const id = installations[0]!.id;
  const token = call(
    "POST",
    `app/installations/${id}/access_tokens`,
    null,
    jwt,
  );
  assert.equal(token.status, 201);
  assert.match(token.body.token, /^ghs_/);
  const repos = call(
    "GET",
    "installation/repositories",
    null,
    token.body.token,
  ).body;
  assert.deepEqual(
    (repos.repositories as Json[]).map((row) => row.full_name),
    [SAMPLE_REPO_NAME],
  );
  assert.ok(
    !github.writes.some((write) => write.path.includes("access_tokens")),
    "minting a token is not a write anyone sees",
  );
});

test("GitHub refuses what it refuses: off-diff comments, person check runs, bad tokens", async () => {
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Refusals",
    files: { "src/math.ts": "export const add = 2;\n" },
  });
  const n = pull.number;
  const bot = "ghs_refusals";
  github.tokens.add(bot);
  const offDiff = call(
    "POST",
    `${BASE}/pulls/${n}/reviews`,
    {
      event: "COMMENT",
      body: "s",
      comments: [{ path: "src/math.ts", line: 999, body: "nowhere" }],
    },
    bot,
  );
  assert.equal(offDiff.status, 422);
  assert.equal(
    github.reviews.filter((review) => review.number === n).length,
    0,
    "the whole review is rejected",
  );
  const single = call("POST", `${BASE}/pulls/${n}/comments`, {
    path: "src/math.ts",
    line: 50,
    body: "nowhere",
    commit_id: pull.headSha,
  });
  assert.equal(single.status, 422);
  const placed = call("POST", `${BASE}/pulls/${n}/comments`, {
    path: "src/math.ts",
    line: 1,
    body: "here",
    commit_id: pull.headSha,
  });
  assert.equal(placed.status, 201);

  const personRun = call("POST", `${BASE}/check-runs`, {
    name: "x",
    head_sha: pull.headSha,
  });
  assert.equal(personRun.status, 403);
  assert.equal(
    call("GET", `${BASE}/pulls/${n}`, null, "ghp_not_a_real_token").status,
    401,
  );
  assert.equal(call("GET", `${BASE}/pulls/${n}`, null, null).status, 200);
  assert.equal(
    call("POST", `${BASE}/issues/${n}/comments`, { body: "x" }, null).status,
    401,
  );
  assert.equal(
    call("GET", "app/installations", null, await appJwt("999")).status,
    401,
    "a JWT for another App",
  );
  assert.equal(
    call("GET", "app/installations").status,
    401,
    "a PAT on App routes",
  );
  const json = call("GET", `${BASE}/pulls/${n}`).body;
  assert.notEqual(json.id, json.number);
});

test("paging stops at 100, and a binary or huge diff has no patch", () => {
  const big = Array.from({ length: 3100 }, (_, i) => `line ${i}`).join("\n");
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Big",
    files: {
      "big.txt": `${big}\n`,
      "logo.bin": "\u0000\u0001\u0002binary\u0000",
      "small.txt": "small\n",
    },
  });
  const files = call("GET", `${BASE}/pulls/${pull.number}/files`)
    .body as Json[];
  const byName = Object.fromEntries(files.map((file) => [file.filename, file]));
  assert.ok(!("patch" in byName["big.txt"]), "too large");
  assert.equal(byName["big.txt"].additions, 3100);
  assert.ok(!("patch" in byName["logo.bin"]), "binary");
  assert.ok("patch" in byName["small.txt"]);
  for (let index = 0; index < 101; index++) {
    github.commitToDefault(SAMPLE_REPO_NAME, { "count.txt": `${index}\n` });
  }
  const commits = call("GET", `${BASE}/commits?per_page=500`).body as Json[];
  assert.equal(commits.length, 100);
});

test("an aged pull request has commits dated to match, and people move updated_at", () => {
  const opened = daysAgo(700);
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Old",
    at: opened,
    files: { "old.txt": "old\n" },
  });
  const json = call("GET", `${BASE}/pulls/${pull.number}`).body;
  assert.equal(json.created_at, opened);
  assert.equal(json.updated_at, opened);
  const commits = call("GET", `${BASE}/pulls/${pull.number}/commits`)
    .body as Json[];
  assert.equal(
    new Date(commits[0]!.commit.author.date).toISOString().slice(0, 10),
    opened.slice(0, 10),
  );

  const said = daysAgo(600);
  const comment = github.comment(pull, "a thought", { at: said });
  assert.equal(pull.updatedAt, said);
  const edited = daysAgo(500);
  github.editComment(comment, "a better thought", edited);
  assert.equal(pull.updatedAt, edited);
  const verdict = github.review(pull, {
    state: "CHANGES_REQUESTED",
    body: "Please add a test.",
    at: daysAgo(400),
  });
  assert.equal(pull.updatedAt, verdict.submittedAt);
  const reviews = call("GET", `${BASE}/pulls/${pull.number}/reviews`)
    .body as Json[];
  assert.equal(reviews.at(-1)!.state, "CHANGES_REQUESTED");

  // The product's own comment moves it too.
  const before = pull.updatedAt;
  call("POST", `${BASE}/issues/${pull.number}/comments`, { body: "noted" });
  assert.ok(pull.updatedAt > before);
});

test("a bot is a Bot, and the pull request list leaves out what only pulls/N has", () => {
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Bump",
    author: "renovate[bot]",
    authorType: "Bot",
    files: { "deps.txt": "1\n" },
  });
  const comment = github.comment(pull, "beep", {
    user: "helper[bot]",
    type: "Bot",
  });
  assert.equal(comment.user.type, "Bot");
  const listed = (
    call("GET", `${BASE}/pulls?state=open&per_page=100`).body as Json[]
  ).find((row) => row.number === pull.number)!;
  assert.equal(listed.user.type, "Bot");
  for (const key of ["additions", "deletions", "changed_files", "commits"]) {
    assert.ok(!(key in listed), `${key} is only on pulls/N`);
  }
  const single = call("GET", `${BASE}/pulls/${pull.number}`).body;
  assert.equal(single.changed_files, 1);
});

test("a multi-line comment must start and end in one hunk", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const text = () => `${lines.join("\n")}\n`;
  const base = github.openPull(SAMPLE_REPO_NAME, {
    title: "Forty lines",
    files: { "long.txt": text() },
  });
  github.merge(base);
  // Two edits far apart: hunks at lines 2-8 and 27-33 on both sides.
  lines[4] = "changed 5";
  lines[29] = "changed 30";
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Two hunks",
    files: { "long.txt": text() },
  });
  const post = (comment: Json) =>
    call("POST", `${BASE}/pulls/${pull.number}/comments`, {
      path: "long.txt",
      body: "range",
      commit_id: pull.headSha,
      ...comment,
    });

  const across = post({ start_line: 5, line: 30 });
  assert.equal(across.status, 422);
  assert.deepEqual(across.body.errors, ["Line could not be resolved"]);
  assert.equal(
    post({ start_line: 5, start_side: "LEFT", line: 30 }).status,
    422,
    "across hunks and sides",
  );
  const review = call("POST", `${BASE}/pulls/${pull.number}/reviews`, {
    event: "COMMENT",
    body: "s",
    commit_id: pull.headSha,
    comments: [{ path: "long.txt", start_line: 5, line: 30, body: "range" }],
  });
  assert.equal(review.status, 422);

  assert.equal(post({ start_line: 3, line: 7 }).status, 201);
  assert.equal(
    post({ start_line: 5, start_side: "LEFT", line: 6 }).status,
    201,
    "both sides of one hunk",
  );
  assert.equal(post({ line: 30 }).status, 201);
});

test("collaborator permission answers each role as GitHub does", () => {
  const permission = (login: string) =>
    call("GET", `${BASE}/collaborators/${login}/permission`).body;
  for (const [role, level] of [
    ["admin", "admin"],
    ["maintain", "write"],
    ["write", "write"],
    ["triage", "read"],
    ["read", "read"],
  ] as const) {
    github.roles.set(`is-${role}`, role);
    assert.deepEqual(permission(`is-${role}`), {
      permission: level,
      role_name: role,
    });
  }
  assert.deepEqual(permission("unknown"), {
    permission: "write",
    role_name: "write",
  });
});

test("the product's write access check follows the role set here", async () => {
  const client: GitHubClient = {
    request: <T>(path: string) => Promise.resolve(call("GET", path).body as T),
    pages: () => Promise.resolve([]),
  };
  for (const [role, allowed] of [
    ["admin", true],
    ["maintain", true],
    ["write", true],
    ["triage", false],
    ["read", false],
  ] as const) {
    github.roles.set(`can-${role}`, role);
    assert.equal(
      await hasWriteAccess(client, SAMPLE_REPO_NAME, `can-${role}`),
      allowed,
      role,
    );
  }
});
