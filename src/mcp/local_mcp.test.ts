/** `co-maintainer mcp` driven by an MCP client over stdio, against reviews and
 * guides saved on this computer. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { savePrCarry, saveLocalCarry } from "../local/carry_over_store.ts";
import { localSubjectId, prSubjectId } from "../local/carry_over_store.ts";
import type { StoredFinding } from "../review/carry_over.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { locationEnv } from "../testing/locations.ts";
import { McpClient } from "../tools/mcp_client.ts";
import { mkdirPath, writeTextFile } from "../testing/runtime.ts";
import { answerLine } from "./server.ts";

const MAIN = fileURLToPath(new URL("../../main.ts", import.meta.url));
const REPO = "acme/widget";

const BODY = [
  "The loop reads one element past the end.",
  "",
  "Suggestion: `src/a.ts:3`",
  "",
  "```suggestion",
  "for (const item of list) {",
  "```",
].join("\n");

function finding(id: string, title: string): StoredFinding {
  return {
    id,
    path: "src/a.ts",
    lineFrom: 3,
    lineTo: 3,
    title,
    bodyMd: BODY,
    anchorText: null,
    severity: "high",
    firstSeenReviewId: null,
  };
}

async function saveFixtures(root: string): Promise<void> {
  const snapshot = {
    files: [],
    visiblePaths: [],
    guideBuiltAt: null,
  };
  await savePrCarry({
    ...snapshot,
    subjectId: prSubjectId(REPO, 7),
    findings: [finding("f1", "Off by one")],
    headSha: "abc123",
  });
  await saveLocalCarry({
    ...snapshot,
    subjectId: localSubjectId(REPO, "/work/widget", "feature"),
    findings: [finding("f2", "Branch finding")],
  });
  // A repository whose name starts with the same letters is another one.
  await savePrCarry({
    ...snapshot,
    subjectId: prSubjectId(`${REPO}-docs`, 99),
    findings: [finding("f3", "Another repository")],
  });
  const guides = `${root}/repos/${REPO}`;
  await mkdirPath(guides, { recursive: true });
  await writeTextFile(`${guides}/PR_REVIEW_GUIDE.md`, "- Test it [R1]\n");
  await writeTextFile(
    `${guides}/RULES.json`,
    JSON.stringify({
      schemaVersion: 1,
      builtAt: "2026-12-01T00:00:00.000Z",
      rules: {
        R1: { file: "PR_REVIEW_GUIDE.md", text: "Test it", sources: [] },
      },
    }),
  );
}

/** Every file under `root` with its content, to show that nothing changed. */
function fingerprint(root: string): string[] {
  return readdirSync(root, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const path = join(root, name);
      if (statSync(path).isDirectory()) return name;
      const hash = createHash("sha256").update(readFileSync(path));
      return `${name} ${hash.digest("hex")}`;
    });
}

async function withServer(
  fn: (client: McpClient, root: string, tools: string[]) => Promise<void>,
  fixtures = true,
): Promise<void> {
  await withIsolatedHome(async (root) => {
    if (fixtures) await saveFixtures(root);
    const { client, tools } = await McpClient.start({
      command: process.execPath,
      args: [MAIN, "mcp"],
      env: {
        ...locationEnv(root),
        CM_CONFIG_PATH: `${root}/config.json`,
        CM_APP_DB: `${root}/app.db`,
        CM_REPOS_DIR: `${root}/repos`,
      },
      tools: [],
    });
    try {
      await fn(
        client,
        root,
        tools.map((tool) => tool.name),
      );
    } finally {
      await client.stop();
    }
  });
}

async function call(client: McpClient, name: string, args: unknown) {
  const result = await client.call(name, args, 10_000);
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.text);
}

test("the three tools answer from the reviews on this computer and write nothing", async () => {
  await withServer(async (client, root, tools) => {
    assert.deepEqual(tools, ["list_findings", "get_finding", "get_repo_rules"]);
    const before = fingerprint(root);
    const unchanged = () => assert.deepEqual(fingerprint(root), before);

    const list = await call(client, "list_findings", { repo: REPO, pr: 7 });
    assert.equal(list.review.headSha, "abc123");
    assert.deepEqual(list.findings, [
      {
        id: "f1",
        severity: "high",
        title: "Off by one",
        path: "src/a.ts",
        lineFrom: 3,
        lineTo: 3,
        state: "open",
      },
    ]);
    unchanged();

    const branch = await call(client, "list_findings", {
      repo: "Acme/Widget",
      branch: "feature",
    });
    assert.equal(branch.findings[0].id, "f2");
    unchanged();

    const one = await call(client, "get_finding", {
      repo: REPO,
      pr: 7,
      id: "f1",
    });
    assert.equal(one.finding.body, BODY);
    assert.deepEqual(one.finding.suggestion, {
      path: "src/a.ts",
      from: 3,
      to: 3,
      code: "for (const item of list) {",
    });
    unchanged();

    const rules = await call(client, "get_repo_rules", { repo: REPO });
    assert.equal(rules.rules[0].id, "R1");
    assert.equal(rules.rules[0].text, "Test it");
    assert.equal(rules.settings.reviewBlocking, "model");
    unchanged();
  });
});

test("what cannot be answered is an MCP error with a message, and the server goes on", async () => {
  await withServer(async (client, root) => {
    const before = fingerprint(root);
    const refused = async (
      name: string,
      args: unknown,
      message: RegExp,
    ): Promise<void> => {
      const result = await client.call(name, args, 10_000);
      assert.equal(result.isError, true, result.text);
      assert.match(result.text, message);
      assert.deepEqual(fingerprint(root), before);
    };
    const other = "acme/unknown";
    await refused(
      "list_findings",
      { repo: other, pr: 7 },
      /Unknown repository/,
    );
    await refused(
      "get_finding",
      { repo: other, pr: 7, id: "f1" },
      /Unknown repository/,
    );
    await refused("get_repo_rules", { repo: other }, /Unknown repository/);
    await refused(
      "list_findings",
      { repo: REPO, pr: 99 },
      /No local review of pull request #99/,
    );
    await refused(
      "get_finding",
      { repo: REPO, pr: 99, id: "f1" },
      /No local review of pull request #99/,
    );
    await refused(
      "list_findings",
      { repo: REPO, branch: "nope" },
      /No local review of branch nope/,
    );
    await refused(
      "get_finding",
      { repo: REPO, pr: 7, id: "f9" },
      /No open finding f9/,
    );
    await refused("list_findings", { repo: REPO }, /exactly one of pr or/);
    await refused("get_repo_rules", { repo: "../.." }, /owner\/repo/);
    await assert.rejects(client.call("close_finding", {}, 10_000));
    await call(client, "list_findings", { repo: REPO, pr: 7 });
  });
});

test("on a computer with no reviews the server creates no store", async () => {
  await withServer(async (client, root) => {
    const before = fingerprint(root);
    const result = await client.call(
      "list_findings",
      { repo: REPO, pr: 1 },
      10_000,
    );
    assert.equal(result.isError, true);
    assert.deepEqual(fingerprint(root), before);
  }, false);
});

test("a line that is not a request is answered or ignored, never a crash", async () => {
  assert.match((await answerLine("not json"))!, /-32700/);
  assert.match((await answerLine("[1]"))!, /-32600/);
  assert.match(
    (await answerLine('{"jsonrpc":"2.0","id":1,"method":"resources/list"}'))!,
    /-32601/,
  );
  assert.equal(
    await answerLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'),
    undefined,
  );
});

test("the config example on the docs page starts the server", async () => {
  const page = readFileSync(
    new URL("../../docs/md/mcp.md", import.meta.url),
    "utf8",
  );
  const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(page)![1]!);
  const server = example.mcpServers["co-maintainer"];
  assert.equal(server.command, "co-maintainer");
  let stdout = "";
  // The command reads the config at start to pick its source, so it runs in
  // a home of its own.
  await withIsolatedHome(async (root) => {
    // `co-maintainer` is what npm installs for `main.ts`.
    const child = spawn(process.execPath, [MAIN, ...server.args], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH ?? "",
        ...locationEnv(root),
        CM_CONFIG_PATH: `${root}/config.json`,
      },
    });
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
  });
  const listed = JSON.parse(stdout).result.tools;
  assert.equal(listed.length, 3);
  for (const tool of listed) assert.ok(page.includes(`\`${tool.name}`));
});
