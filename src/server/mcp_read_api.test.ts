/** co-maintainer MCP read API of a server: off until an admin turns it on, and
 * open only to a remote token that was given `mcp:read`.
 *
 * The names this file fixes:
 * - setting `coMaintainerMcpAccess` on `GET` and `PUT /api/settings`
 * - `mcpRead` on `POST /api/remote-tokens`
 * - `GET /api/remote/mcp/findings?repo=owner/name&pr=N`, open findings
 * - `GET /api/remote/mcp/findings/:id?repo=owner/name`, one finding
 * - `GET /api/remote/mcp/rules?repo=owner/name`, rules and review settings */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, type App } from "./app.ts";
import { reposDir, writeUserConfig } from "../config.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { insertFinding } from "../store/findings.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const PASSWORD = "mcp-read-api-test";
const REPO = "acme/widgets";
const OFF_MESSAGE = "co-maintainer MCP is turned off on this server.";
const RULE = "Durations are always given in milliseconds.";

const ENDPOINTS = [
  `/api/remote/mcp/findings?repo=${REPO}&pr=7`,
  `/api/remote/mcp/findings/open-1?repo=${REPO}`,
  `/api/remote/mcp/rules?repo=${REPO}`,
];

async function seed(): Promise<void> {
  activateRepo(REPO, 1);
  markKnowledgeBuilt(REPO, "base");
  updateRepoSettings(REPO, { review_scope: "incremental" });
  const dir = `${reposDir()}/${REPO}`;
  await mkdirPath(dir, { recursive: true });
  await writeTextFile(`${dir}/INSTRUCTIONS.md`, `- [I1] ${RULE}\n`);
  await writeTextFile(
    `${dir}/RULES.json`,
    JSON.stringify({
      schemaVersion: 1,
      builtAt: "2026-12-01T00:00:00.000Z",
      rules: {
        I1: {
          file: "INSTRUCTIONS.md",
          text: RULE,
          sources: [{ path: "CONTRIBUTING.md", line: 3 }],
        },
      },
    }),
  );
  insertReview({
    id: "review-1",
    repo: REPO,
    prNumber: 7,
    jobId: "job-1",
    headSha: "head",
    baseSha: "base",
    scope: "whole-pr",
    model: "m",
    round: 1,
  });
  setReviewStatus("review-1", "posted", { findings_count: 2 });
  insertFinding({
    id: "open-1",
    reviewId: "review-1",
    severity: "P1",
    path: "src/time.ts",
    lineFrom: 4,
    title: "Wrong duration unit",
    bodyMd: "Use milliseconds.\n\n```suggestion\nconst ms = s * 1000\n```",
  });
  insertFinding({
    id: "closed-1",
    reviewId: "review-1",
    severity: "P2",
    path: "src/format.ts",
    lineFrom: 9,
    title: "Unused import left behind",
    bodyMd: "Remove it.",
    state: "closed",
    closeReason: "dismissed",
  });
}

async function withServer(fn: (app: App) => Promise<void>): Promise<void> {
  const names = ["CM_APP_DB", "CM_CONFIG_PATH", "CM_REPOS_DIR"];
  const before = names.map((name) => getEnv(name));
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  setEnv("CM_CONFIG_PATH", `${tempDirSync()}/config.json`);
  setEnv("CM_REPOS_DIR", `${tempDirSync()}/repos`);
  try {
    await openAppDb();
    await writeUserConfig({ auth: "gh", ai: "none" });
    await seed();
    await fn(createApp({ password: PASSWORD }));
  } finally {
    await closeAppDb();
    names.forEach((name, index) => {
      const value = before[index];
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    });
  }
}

function send(
  app: App,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function signIn(app: App): Promise<string> {
  const response = await send(app, "POST", "/api/login", undefined, {
    password: PASSWORD,
  });
  return (await response.json()).token;
}

async function remoteToken(
  app: App,
  session: string,
  name: string,
  extra: { mcpRead?: boolean } = {},
): Promise<string> {
  const response = await send(app, "POST", "/api/remote-tokens", session, {
    name,
    ...extra,
  });
  assert.equal(response.status, 201);
  return (await response.json()).token;
}

async function setAccess(
  app: App,
  session: string,
  on: boolean,
): Promise<void> {
  const response = await send(app, "PUT", "/api/settings", session, {
    coMaintainerMcpAccess: on,
  });
  assert.equal(response.status, 200);
}

async function accessSetting(app: App, session: string): Promise<unknown> {
  const response = await send(app, "GET", "/api/settings", session);
  return (await response.json()).coMaintainerMcpAccess;
}

async function assertTurnedOff(app: App, token: string): Promise<void> {
  for (const path of ENDPOINTS) {
    const response = await send(app, "GET", path, token);
    assert.equal(response.status, 403, path);
    assert.equal((await response.json()).error.message, OFF_MESSAGE, path);
  }
}

test("access is off by default and every read is refused with the message", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    assert.equal(await accessSetting(app, session), false);
    const reader = await remoteToken(app, session, "reader", { mcpRead: true });
    const reviewer = await remoteToken(app, session, "reviewer");
    await assertTurnedOff(app, reader);
    await assertTurnedOff(app, reviewer);
  });
});

test("turning access off again refuses the reads again", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    const reader = await remoteToken(app, session, "reader", { mcpRead: true });
    await setAccess(app, session, true);
    assert.equal((await send(app, "GET", ENDPOINTS[0]!, reader)).status, 200);
    await setAccess(app, session, false);
    assert.equal(await accessSetting(app, session), false);
    await assertTurnedOff(app, reader);
  });
});

test("access on: a review token without mcp:read gets 403", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    await setAccess(app, session, true);
    assert.equal(await accessSetting(app, session), true);
    const reviewer = await remoteToken(app, session, "reviewer");
    for (const path of ENDPOINTS) {
      const response = await send(app, "GET", path, reviewer);
      assert.equal(response.status, 403, path);
    }
  });
});

test("access on: a token with mcp:read gets the data", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    await setAccess(app, session, true);
    const reader = await remoteToken(app, session, "reader", { mcpRead: true });
    const read = async (path: string): Promise<string> => {
      const response = await send(app, "GET", path, reader);
      assert.equal(response.status, 200, path);
      return JSON.stringify(await response.json());
    };

    const list = await read(ENDPOINTS[0]!);
    assert.ok(list.includes("open-1"), list);
    assert.ok(list.includes("Wrong duration unit"), list);
    assert.ok(!list.includes("Unused import left behind"), list);

    const detail = await read(ENDPOINTS[1]!);
    assert.ok(detail.includes("Wrong duration unit"), detail);
    assert.ok(detail.includes("src/time.ts"), detail);
    assert.ok(detail.includes("const ms = s * 1000"), detail);

    const rules = await read(ENDPOINTS[2]!);
    assert.ok(rules.includes(RULE), rules);
    assert.ok(rules.includes("incremental"), rules);
  });
});

test("access on: a closed finding is not served, the same as an unknown one", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    await setAccess(app, session, true);
    const reader = await remoteToken(app, session, "reader", { mcpRead: true });
    for (const id of ["closed-1", "nope"]) {
      const response = await send(
        app,
        "GET",
        `/api/remote/mcp/findings/${id}?repo=${REPO}`,
        reader,
      );
      assert.equal(response.status, 404, id);
      const text = JSON.stringify(await response.json());
      assert.ok(!text.includes("Unused import left behind"), text);
    }
  });
});

test("access on: the rules answer carries the repository's review system prompt", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    await setAccess(app, session, true);
    const reader = await remoteToken(app, session, "reader", { mcpRead: true });
    const read = async () =>
      (await (await send(app, "GET", ENDPOINTS[2]!, reader)).json()).settings;
    assert.equal((await read()).reviewSystemPrompt, null);
    await writeUserConfig({
      auth: "gh",
      ai: "none",
      repos: { [REPO]: { reviewSystemPrompt: "Check the units." } },
    });
    assert.equal((await read()).reviewSystemPrompt, "Check the units.");
  });
});

test("only a signed-in admin can change the setting", async () => {
  await withServer(async (app) => {
    const session = await signIn(app);
    const reader = await remoteToken(app, session, "reader", { mcpRead: true });
    for (const token of [undefined, reader]) {
      const response = await send(app, "PUT", "/api/settings", token, {
        coMaintainerMcpAccess: true,
      });
      assert.ok([401, 403].includes(response.status), `${response.status}`);
    }
    assert.equal(await accessSetting(app, session), false);
  });
});
