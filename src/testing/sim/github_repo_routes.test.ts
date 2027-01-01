/** The repository routes of the simulated GitHub, one group at a time: what
 * each answers, how it refuses, and what stays unanswered. Every answer of a
 * group is also compared whole with `github_repo_routes.expected.json`, where
 * a commit sha, a time and the
 * installation id are written as placeholders. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RouteRequest } from "./github.ts";
import { SAMPLE_REPO, SAMPLE_REPO_NAME } from "./sample_repo.ts";
import { createWorld } from "./world.ts";

const APP_TOKEN = "ghs_routes";

/** A new GitHub with the sample repository and one pull request. */
function createFixture(world: ReturnType<typeof createWorld>) {
  const repo = world.createRepo(SAMPLE_REPO_NAME, SAMPLE_REPO);
  const github = world.github;
  github.tokens.add(APP_TOKEN);
  const pull = github.openPull(SAMPLE_REPO_NAME, {
    title: "Change",
    files: { "a.txt": "one\n" },
  });
  return { repo, github, pull };
}

/** Each group has its own, so its ids and numbers do not depend on which
 * groups ran before it. */
let world: ReturnType<typeof createWorld>;
let { repo, github, pull } = {} as ReturnType<typeof createFixture>;

type Json = Record<string, any>;

const expected = JSON.parse(
  readFileSync(
    new URL("./github_repo_routes.expected.json", import.meta.url),
    "utf8",
  ),
) as Json;
const answered: Json[] = [];

/** The answers as they can be compared between runs: a sha is numbered in the
 * order it first appears, so equal shas stay equal. */
function stable(value: unknown): unknown {
  const shas: string[] = [];
  const text = JSON.stringify(value)
    // Each world picks its own installation id.
    .replaceAll(`"id":${github.installation.id},`, '"id":"<installation>",')
    .replace(/\b[0-9a-f]{40}\b/g, (sha) => {
      if (!shas.includes(sha)) shas.push(sha);
      return `<sha ${shas.indexOf(sha) + 1}>`;
    })
    .replace(
      /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g,
      "<time>",
    );
  return JSON.parse(text);
}

/** A test of one group: its own checks, then every answer it got. */
function group(name: string, checks: () => void): void {
  test(name, () => {
    world = createWorld();
    answered.length = 0;
    try {
      ({ repo, github, pull } = createFixture(world));
      checks();
      assert.deepEqual(stable(answered), expected[name]);
    } finally {
      world.dispose();
    }
  });
}

function send(
  method: string,
  rest: string,
  body?: unknown,
  token: string = world.secrets.pat,
  via: RouteRequest["via"] = "fetch",
  repository: string = SAMPLE_REPO_NAME,
): { status: number; body: Json } | undefined {
  const result = github.route({
    method,
    url: new URL(`https://api.github.com/repos/${repository}${rest}`),
    body: body ?? null,
    via,
    step: "test",
    token,
  }) as { status: number; body: Json } | undefined;
  answered.push({ call: `${method} ${rest}`, ...result });
  return result;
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

group("the repository and its installation", () => {
  assert.equal(answer(200, "GET", "").full_name, SAMPLE_REPO_NAME);
  assert.equal(answer(200, "GET", "/installation").id, github.installation.id);
});

group("contents and git trees", () => {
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

group("commits and compare", () => {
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

group("releases, labels and permissions", () => {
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

group("pull requests, their comments and reactions", () => {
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

group("pull request sub-routes and what they refuse", () => {
  const base = `/pulls/${pull.number}`;
  const counts = () => [github.comments.length, github.reviews.length];
  assert.equal(answer(200, "GET", `${base}/files?per_page=1`).length, 1);
  assert.equal(answer(200, "GET", `${base}/commits?per_page=1`).length, 1);

  const inline = { path: "a.txt", line: 1, body: "inline" };
  const first = answer(201, "POST", `${base}/comments`, inline);
  const reply = answer(201, "POST", `${base}/comments`, {
    in_reply_to: first.id,
    body: "by field",
  });
  assert.equal(reply.in_reply_to_id, first.id);
  const replies = `${base}/comments/${first.id}/replies`;
  answer(201, "POST", replies, { body: "by path" });
  assert.equal(answer(200, "GET", `${base}/comments`).length, 3);

  const before = counts();
  assert.deepEqual(
    answer(404, "POST", `${base}/comments`, { in_reply_to: 999, body: "x" }),
    NOT_FOUND,
  );
  assert.deepEqual(
    answer(404, "POST", `${base}/comments/999/replies`, { body: "x" }),
    NOT_FOUND,
  );
  const issueComment = answer(201, "POST", `/issues/${pull.number}/comments`, {
    body: "talk",
  });
  assert.deepEqual(
    answer(404, "POST", `${base}/comments/${issueComment.id}/replies`, {}),
    NOT_FOUND,
  );
  answer(422, "POST", `${base}/comments`, { ...inline, line: 9 });
  answer(422, "POST", `${base}/reviews`, {
    event: "COMMENT",
    comments: [inline, { ...inline, line: 9 }],
  });
  for (const event of ["COMMENT", "REQUEST_CHANGES"]) {
    answer(422, "POST", `${base}/reviews`, { event, body: "  " });
  }
  assert.deepEqual(counts(), [before[0]! + 1, before[1]]);

  for (const event of ["APPROVE", "REQUEST_CHANGES", "COMMENT", undefined]) {
    answer(200, "POST", `${base}/reviews`, { event, body: "body" });
  }
  const review = answer(200, "POST", `${base}/reviews`, {
    event: "COMMENT",
    comments: [inline],
  });
  assert.equal(answer(200, "GET", `${base}/reviews?per_page=100`).length, 5);
  const own = answer(200, "GET", `${base}/reviews/${review.id}/comments`);
  assert.equal(own.length, 1);
  assert.deepEqual(answer(200, "GET", `${base}/reviews/999/comments`), []);

  for (const [method, rest] of [
    ["PATCH", ""],
    ["POST", "/files"],
    ["POST", "/commits"],
    ["PUT", "/comments"],
    ["GET", "/comments/1/replies"],
    ["DELETE", "/reviews"],
    ["POST", "/reviews/1/comments"],
    ["GET", "/nope"],
  ] as const) {
    assert.equal(
      send(method, `${base}${rest}`),
      undefined,
      `${method} ${rest}`,
    );
  }
});

group("issues and issue comments", () => {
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

group("check runs are the App's", () => {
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

group("a route no group knows stays unanswered", () => {
  for (const [method, rest] of [
    ["GET", "/forks"],
    ["POST", "/releases"],
    ["GET", "/check-runs"],
  ] as const) {
    assert.equal(send(method, rest), undefined, `${method} ${rest}`);
  }
});

group("a repository GitHub does not have", () => {
  const unknown = (method: string, rest: string) =>
    send(method, rest, null, world.secrets.pat, "fetch", "no/such-repo");
  for (const rest of [
    "",
    "/installation",
    "/git/trees/main",
    "/contents/a.txt",
    "/commits",
    "/compare/a...b",
    "/releases",
    "/labels",
    "/collaborators/x/permission",
    "/pulls/1",
    "/pulls/comments/1",
    "/issues",
    "/issues/1",
    "/check-runs/1",
  ]) {
    assert.equal(unknown("GET", rest)?.status, 404, rest);
  }
  assert.equal(unknown("GET", "/forks"), undefined);
  assert.equal(unknown("DELETE", "/hooks/1"), undefined);
});
