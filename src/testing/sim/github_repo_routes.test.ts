/** The repository routes of the simulated GitHub, one group at a time: what
 * each answers, how it refuses, and what stays unanswered. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { RouteRequest } from "./github.ts";
import { SAMPLE_REPO, SAMPLE_REPO_NAME } from "./sample_repo.ts";
import { createWorld } from "./world.ts";

const world = createWorld();
after(() => world.dispose());
const repo = world.createRepo(SAMPLE_REPO_NAME, SAMPLE_REPO);
const github = world.github;
const APP_TOKEN = "ghs_routes";
github.tokens.add(APP_TOKEN);

const pull = github.openPull(SAMPLE_REPO_NAME, {
  title: "Change",
  files: { "a.txt": "one\n" },
});

type Json = Record<string, any>;

function send(
  method: string,
  rest: string,
  body?: unknown,
  token: string = world.secrets.pat,
  via: RouteRequest["via"] = "fetch",
): { status: number; body: Json } | undefined {
  return github.route({
    method,
    url: new URL(`https://api.github.com/repos/${SAMPLE_REPO_NAME}${rest}`),
    body: body ?? null,
    via,
    step: "test",
    token,
  }) as { status: number; body: Json } | undefined;
}

function answer(
  status: number,
  method: string,
  rest: string,
  body?: unknown,
  token?: string,
): Json {
  const result = send(method, rest, body, token);
  assert.equal(result?.status, status, `${method} ${rest}`);
  return result!.body;
}

const NOT_FOUND = { message: "Not Found" };

test("the repository and its installation", () => {
  assert.equal(answer(200, "GET", "").full_name, SAMPLE_REPO_NAME);
  assert.equal(answer(200, "GET", "/installation").id, github.installation.id);
});

test("contents and git trees", () => {
  const branch = repo.defaultBranch;
  const tree = answer(200, "GET", `/git/trees/${branch}`);
  assert.ok(tree.tree.some((e: Json) => e.path === "src/math.ts"));
  assert.equal(tree.truncated, false);
  const file = answer(200, "GET", "/contents/src/math.ts");
  assert.equal(
    Buffer.from(file.content, "base64").toString(),
    SAMPLE_REPO["src/math.ts"],
  );
  assert.deepEqual(answer(404, "GET", "/git/trees/nope"), NOT_FOUND);
  assert.deepEqual(answer(404, "GET", "/contents/nope.ts"), NOT_FOUND);
});

test("commits and compare", () => {
  const list = answer(200, "GET", `/commits?sha=${pull.headSha}`);
  assert.equal(list[0].sha, pull.headSha);
  const commit = answer(200, "GET", `/commits/${pull.headSha}`);
  assert.deepEqual(
    commit.files.map((f: Json) => f.filename),
    ["a.txt"],
  );
  const compare = answer(
    200,
    "GET",
    `/compare/${repo.defaultBranch}...${pull.headSha}`,
  );
  assert.equal(compare.status, "ahead");
  assert.equal(compare.ahead_by, 1);
  assert.deepEqual(answer(404, "GET", "/commits?sha=nope"), NOT_FOUND);
  assert.deepEqual(answer(404, "GET", "/commits/nope"), NOT_FOUND);
  assert.deepEqual(answer(404, "GET", "/compare/nope...nope"), NOT_FOUND);
});

test("releases, labels and permissions", () => {
  assert.deepEqual(answer(200, "GET", "/releases"), []);
  assert.deepEqual(answer(201, "POST", "/labels", { name: "bug" }), {
    name: "bug",
  });
  assert.deepEqual(answer(422, "POST", "/labels", { name: "bug" }), {
    message: "Validation Failed",
  });
  assert.deepEqual(answer(200, "GET", "/labels"), [{ name: "bug" }]);
  assert.equal(
    answer(200, "GET", "/collaborators/x/permission").permission,
    "write",
  );
});

test("pull requests, their comments and reactions", () => {
  assert.equal(answer(200, "GET", "/pulls")[0].number, pull.number);
  assert.equal(answer(200, "GET", `/pulls/${pull.number}`).title, "Change");
  assert.deepEqual(answer(404, "GET", "/pulls/999"), NOT_FOUND);
  assert.deepEqual(
    answer(404, "PATCH", "/pulls/comments/999", { body: "x" }),
    NOT_FOUND,
  );
  answer(201, "POST", "/pulls/comments/999/reactions", { content: "+1" });
  assert.equal(send("DELETE", `/pulls/${pull.number}`), undefined);
});

test("issues and issue comments", () => {
  const issue = answer(201, "POST", "/issues", { title: "Bug" });
  assert.equal(answer(200, "GET", `/issues/${issue.number}`).title, "Bug");
  const comment = answer(201, "POST", `/issues/${issue.number}/comments`, {
    body: "hi",
  });
  const path = `/issues/comments/${comment.id}`;
  assert.equal(answer(200, "GET", path).body, "hi");
  assert.equal(answer(200, "PATCH", path, { body: "bye" }).body, "bye");
  answer(201, "POST", `${path}/reactions`, { content: "+1" });
  assert.deepEqual(answer(404, "GET", "/issues/comments/999"), NOT_FOUND);
  assert.deepEqual(answer(404, "GET", "/issues/999"), NOT_FOUND);
  assert.equal(send("DELETE", path), undefined);
});

test("check runs are the App's", () => {
  const refused = { message: "You must authenticate via a GitHub App." };
  const run = { name: "ci", head_sha: pull.headSha };
  assert.deepEqual(answer(403, "POST", "/check-runs", run), refused);
  assert.equal(send("POST", "/check-runs", run, APP_TOKEN, "gh")?.status, 403);
  const made = answer(201, "POST", "/check-runs", run, APP_TOKEN);
  const path = `/check-runs/${made.id}`;
  assert.equal(answer(200, "GET", path).name, "ci");
  const done = answer(200, "PATCH", path, { conclusion: "success" }, APP_TOKEN);
  assert.equal(done.status, "completed");
  assert.equal(
    answer(200, "GET", `/commits/${pull.headSha}/check-runs`).total_count,
    1,
  );
  assert.deepEqual(answer(404, "GET", "/check-runs/999"), NOT_FOUND);
  assert.equal(send("DELETE", path, undefined, APP_TOKEN), undefined);
});

test("a route no group knows stays unanswered", () => {
  for (const [method, rest] of [
    ["GET", "/forks"],
    ["POST", "/releases"],
    ["GET", "/check-runs"],
  ] as const) {
    assert.equal(send(method, rest), undefined, `${method} ${rest}`);
  }
});
