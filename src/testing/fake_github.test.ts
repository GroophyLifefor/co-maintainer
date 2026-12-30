/** Pins what the fake GitHub answers, endpoint by endpoint, failure answers
 * included: status, body with its field order, state and request log. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type FakeGithub, startFakeGithub } from "./fake_github.ts";

let dir: string;
let base: string;
let head: string;
let fake: FakeGithub;
const repos = ["octo/demo", "octo/other"];

function git(...args: string[]): string {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "fake-github-"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, "gone.txt"), "bye\n");
  writeFileSync(join(dir, "old name.txt"), "same\nsame\nsame\n");
  git("add", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "two\n");
  writeFileSync(join(dir, "new.txt"), "hi\n");
  git("rm", "-q", "gone.txt");
  git("mv", "old name.txt", "renamed.txt");
  git("add", ".");
  git("commit", "-qm", "head");
  head = git("rev-parse", "HEAD");
  fake = await startFakeGithub({ repos, bare: dir });
});

// The setup can fail before the fake starts, and a failed stop must not keep
// the directory.
after(async () => {
  try {
    await fake?.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Status and the raw body, so that field order is compared too. */
async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fake.url}${path}`, {
    method,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  assert.equal(response.headers.get("content-type"), "application/json");
  return `${response.status} ${await response.text()}`;
}

const answer = (status: number, body: unknown) =>
  `${status} ${JSON.stringify(body)}`;
const notFound = answer(404, { message: "Not Found" });
const repo = "/repos/octo/demo";

test("installation, token and repository list", async () => {
  assert.equal(
    await call("GET", "/app/installations"),
    answer(200, [
      {
        id: 1,
        account: { login: "octo", type: "User" },
        suspended_at: null,
        permissions: { issues: "write", checks: "write", contents: "read" },
        events: ["pull_request", "issue_comment", "push"],
      },
    ]),
  );
  const token = await call("POST", "/app/installations/1/access_tokens");
  assert.match(
    token,
    /^201 \{"token":"ghs_fake","expires_at":"\d{4}-[^"]+Z"\}$/,
  );
  assert.equal(
    await call("GET", "/installation/repositories"),
    answer(200, {
      repositories: repos.map((full_name) => ({ full_name, private: false })),
    }),
  );
  assert.equal(
    await call("POST", "/app/installations/2/access_tokens"),
    notFound,
  );
  assert.equal(await call("POST", "/app/installations"), notFound);
});

test("repository root, unknown repository and unknown routes", async () => {
  for (const name of repos)
    assert.equal(
      await call("GET", `/repos/${name}`),
      answer(200, { full_name: name, default_branch: "main" }),
    );
  assert.equal(await call("GET", "/repos/octo/absent"), notFound);
  assert.equal(await call("POST", repo), notFound);
  assert.equal(await call("GET", `${repo}/pulls`), notFound);
  assert.equal(await call("GET", `${repo}/labels`), notFound);
  assert.equal(await call("GET", `${repo}/check-runs`), notFound);
});

test("compare, contents and commits come from git", async () => {
  const compare = await call("GET", `${repo}/compare/${base}...${head}`);
  const file = (
    filename: string,
    status: string,
    additions: number,
    deletions: number,
    patch: string,
    previous?: string,
  ) => ({
    filename,
    previous_filename: previous,
    status,
    additions,
    deletions,
    changes: additions + deletions,
    patch,
  });
  assert.equal(
    compare,
    answer(200, {
      files: [
        file("a.txt", "modified", 1, 1, "@@ -1 +1 @@\n-one\n+two"),
        file("gone.txt", "removed", 0, 1, "@@ -1 +0,0 @@\n-bye"),
        file("new.txt", "added", 1, 0, "@@ -0,0 +1 @@\n+hi"),
        file("renamed.txt", "renamed", 0, 0, "", "old name.txt"),
      ],
    }),
  );
  const content = (path: string, text: string) =>
    answer(200, {
      path,
      encoding: "base64",
      content: Buffer.from(text).toString("base64"),
    });
  assert.equal(
    await call("GET", `${repo}/contents/a.txt`),
    content("a.txt", "two\n"),
  );
  assert.equal(
    await call("GET", `${repo}/contents/old%20name.txt?ref=${base}`),
    content("old name.txt", "same\nsame\nsame\n"),
  );
  assert.equal(await call("GET", `${repo}/contents/absent`), notFound);
  assert.equal(
    await call("GET", `${repo}/commits`),
    answer(200, [{ sha: head }]),
  );
  assert.equal(
    await call("GET", `${repo}/commits?sha=${base}&path=a.txt`),
    answer(200, [{ sha: base }]),
  );
  assert.equal(
    await call("GET", `${repo}/commits?path=absent`),
    answer(200, []),
  );
  const failed = await call("GET", `${repo}/commits?sha=nothing`);
  assert.match(failed, /^500 \{"message":"Error: /);
});

test("collaborator permission and labels", async () => {
  fake.state.roles.set("a b", "triage");
  assert.equal(
    await call("GET", `${repo}/collaborators/a%20b/permission`),
    answer(200, { permission: "read", role_name: "triage" }),
  );
  assert.equal(
    await call("POST", `${repo}/labels`, { name: "bug" }),
    answer(201, { name: "bug" }),
  );
  assert.equal(
    await call("POST", `${repo}/labels`, { name: "bug" }),
    answer(422, { message: "Validation Failed" }),
  );
  assert.equal(
    await call("POST", `${repo}/labels`, "not json"),
    answer(201, { name: "" }),
  );
  assert.deepEqual([...fake.state.labels], ["bug", ""]);
});

test("issues and comments", async () => {
  assert.equal(
    await call("POST", `${repo}/issues`, {
      title: "t",
      body: "b",
      labels: ["bug"],
    }),
    answer(201, { number: 1, id: 1000 }),
  );
  assert.equal(
    await call("POST", `${repo}/issues`, ""),
    answer(201, { number: 2, id: 1001 }),
  );
  assert.equal(
    await call("POST", `${repo}/issues/1/comments`, { body: "hello" }),
    answer(201, { id: 1002 }),
  );
  assert.equal(
    await call("GET", `${repo}/issues/1/comments`),
    answer(200, [
      { id: 1002, body: "hello", user: { login: "co-maintainer[bot]" } },
    ]),
  );
  const seen = (state: string, closed_by: unknown) =>
    answer(200, { number: 1, state, closed_by });
  assert.equal(await call("GET", `${repo}/issues/1`), seen("open", null));
  fake.state.closeDenied = true;
  assert.equal(
    await call("PATCH", `${repo}/issues/1`, { state: "closed" }),
    answer(403, { message: "Resource not accessible by integration" }),
  );
  fake.state.closeDenied = false;
  assert.equal(
    await call("PATCH", `${repo}/issues/1`, { state: "open" }),
    answer(200, { number: 1, state: "open" }),
  );
  // A PATCH on the comments path closes the issue too.
  assert.equal(
    await call("PATCH", `${repo}/issues/1/comments`, { state: "closed" }),
    answer(200, { number: 1, state: "closed" }),
  );
  assert.equal(
    await call("GET", `${repo}/issues/1`),
    seen("closed", { login: "co-maintainer[bot]", type: "Bot" }),
  );
  fake.reopen(1);
  assert.equal(await call("GET", `${repo}/issues/1`), seen("open", null));
  fake.closeAsUser(1);
  assert.equal(
    await call("GET", `${repo}/issues/1`),
    seen("closed", { login: "maintainer", type: "User" }),
  );
  assert.equal(await call("DELETE", `${repo}/issues/1`), notFound);
  assert.equal(await call("GET", `${repo}/issues/9`), notFound);
  assert.equal(await call("POST", `${repo}/issues/9/comments`, {}), notFound);
});

test("check runs", async () => {
  assert.equal(
    await call("POST", `${repo}/check-runs`, { head_sha: head, name: "n" }),
    answer(201, { id: 1003 }),
  );
  assert.deepEqual(fake.state.checkRuns, [
    {
      id: 1003,
      head_sha: head,
      name: "n",
      status: "queued",
      conclusion: null,
      output: null,
    },
  ]);
  const update = {
    status: "completed",
    conclusion: "success",
    output: { title: "ok" },
  };
  assert.equal(
    await call("PATCH", `${repo}/check-runs/1003`, update),
    answer(200, { id: 1003 }),
  );
  assert.equal(
    await call("PATCH", `${repo}/check-runs/1003`, {}),
    answer(200, { id: 1003 }),
  );
  assert.deepEqual(fake.state.checkRuns[0], {
    id: 1003,
    head_sha: head,
    name: "n",
    ...update,
  });
  assert.equal(await call("PATCH", `${repo}/check-runs/9`, {}), notFound);
});

test("every request is logged with its query, the refused ones too", async () => {
  fake.state.requests.length = 0;
  await call("GET", "/nowhere?x=1");
  await call("GET", `${repo}/commits?path=a.txt`);
  assert.deepEqual(fake.state.requests, [
    { method: "GET", path: "/nowhere?x=1" },
    { method: "GET", path: `${repo}/commits?path=a.txt` },
  ]);
});
