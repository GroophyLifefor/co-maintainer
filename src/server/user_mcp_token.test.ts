/** A user's own MCP token, made on the Account page, reads through the server
 * MCP what that user sees on the dashboard and nothing else.
 *
 * What these tests expect of the server, with the `rbac` module:
 *
 * - `GET /settings/account` shows `MCP token: none` or `MCP token: created
 *   <date>`, with the buttons New token and Revoke.
 * - `POST /api/account/mcp-token` makes the signed in user's token, in place of
 *   the one they had, and answers 201 with `{ token }`. Only this answer holds
 *   the token.
 * - `DELETE /api/account/mcp-token` revokes it and answers 204.
 * - the token is a bearer token of `/api/remote/mcp/`.
 * - `DELETE /api/users/:id` removes a user, as on the Users page.
 *
 * GitHub is a stand-in that replaces `fetch`, so nothing leaves the machine.
 * The password sign-in is an admin. `mia` is a Member whose GitHub list has
 * `acme/shared` and not `acme/secret`. `acme/open` is public. */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { insertFinding } from "../store/findings.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";
import { createApp, type App } from "./app.ts";

const root = isolateTestFile();

const DAY = 86_400_000;
const PASSWORD = "correct-horse";
const ORIGIN = "http://localhost";
const MIA = { id: 1001, login: "mia" };
const SHARED = "acme/shared";
const SECRET = "acme/secret";
const OPEN = "acme/open";
const REPOS = [SHARED, SECRET, OPEN];
const OFF_ON_SERVER = "co-maintainer MCP is turned off on this server.";
const OFF_ON_PAGE = "MCP is turned off on this server. Ask an admin.";

const github = { refreshFails: false };

async function fakeGithub(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname === "/login/oauth/access_token") {
    const sent = `${url.search}&${await request.text()}`;
    if (github.refreshFails && sent.includes("refresh_token")) {
      return Response.json({ error: "bad_refresh_token" });
    }
    return Response.json({
      access_token: "user-token",
      expires_in: 8 * 3600,
      refresh_token: "user-refresh",
      refresh_token_expires_in: 180 * 86_400,
    });
  }
  if (url.pathname === "/user") return Response.json(MIA);
  if (url.pathname === "/user/installations") {
    return Response.json({ total_count: 1, installations: [{ id: 9 }] });
  }
  if (url.pathname === "/user/installations/9/repositories") {
    return Response.json({
      total_count: 1,
      repositories: [{ full_name: SHARED, private: true }],
    });
  }
  const one = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)?.[1];
  if (one === OPEN) {
    return Response.json({
      full_name: OPEN,
      private: false,
      visibility: "public",
    });
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
}

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = fakeGithub as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

/** A reviewed pull request with one open finding, and rules to read. */
function seed(repo: string, number: number): void {
  activateRepo(repo, 9);
  markKnowledgeBuilt(repo, "base");
  const id = `review-${number}`;
  insertReview({
    id,
    repo,
    prNumber: 7,
    jobId: `job-${number}`,
    headSha: "h",
    baseSha: "b",
    scope: "whole-pr",
    model: "m",
    round: 1,
  });
  setReviewStatus(id, "posted", { findings_count: 1, open_count: 1 });
  insertFinding({
    id: `finding-${number}`,
    reviewId: id,
    severity: "P1",
    path: "src/a.ts",
    title: `Broken thing in ${repo}`,
    bodyMd: "b",
  });
}

/** The three MCP reads of a repository. */
function reads(repo: string): string[] {
  const number = REPOS.indexOf(repo) + 1;
  return [
    `/api/remote/mcp/findings?repo=${repo}&pr=7`,
    `/api/remote/mcp/findings/finding-${number}?repo=${repo}`,
    `/api/remote/mcp/rules?repo=${repo}`,
  ];
}

type Answer = { status: number; text: string };

/** Each request comes from an address of its own, so the lockout for refused
 * tokens does not answer in place of the check a test is about. */
let addresses = 0;
const address = () => `10.0.${++addresses >> 8}.${addresses & 255}`;

/** One browser: it keeps the cookies the server sets. */
type Browser = {
  send(method: string, path: string, body?: unknown): Promise<Response>;
};

function browser(app: App): Browser {
  const cookies = new Map<string, string>();
  return {
    async send(method, path, body) {
      const headers = new Headers({
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
      });
      const pairs = [...cookies].map(([name, value]) => `${name}=${value}`);
      // punctuation: code, a Cookie header separates its pairs with a semicolon
      const jar = pairs.join("; ");
      if (jar) headers.set("cookie", jar);
      const response = await app.fetch(
        new Request(new URL(path, ORIGIN), {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        address(),
      );
      for (const cookie of response.headers.getSetCookie()) {
        // punctuation: code, the first part of Set-Cookie is the pair
        const pair = cookie.split(";")[0]!;
        const at = pair.indexOf("=");
        const value = pair.slice(at + 1);
        if (value) cookies.set(pair.slice(0, at), value);
        else cookies.delete(pair.slice(0, at));
      }
      return response;
    },
  };
}

type Server = {
  admin: Browser;
  member: Browser;
  memberId: number;
  /** A request that carries only a bearer token, as the MCP sends it. */
  bearer(
    token: string,
    path: string,
    method?: string,
    body?: unknown,
  ): Promise<Answer>;
  setAccess(on: boolean): Promise<void>;
};

/** A server with the `rbac` module, MCP access on, and the Member signed in
 * with GitHub. */
async function withServer(fn: (server: Server) => Promise<void>) {
  const previous = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  github.refreshFails = false;
  try {
    await openAppDb();
    await writeUserConfig({ auth: "gh", ai: "none" });
    const signer = makeTestSigner();
    const app = createApp({
      password: PASSWORD,
      licenseKeys: signer.keys,
      auth: { password: true, github: true },
      githubOAuth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        allowedUser: MIA.login,
      },
    });

    const admin = browser(app);
    const login = await admin.send("POST", "/api/login", {
      password: PASSWORD,
    });
    assert.equal(login.status, 200);
    const now = Date.now();
    const loaded = await admin.send("POST", "/api/license", {
      text: signer.sign({
        install_id: readInstallId(getAppDb()),
        modules: ["rbac"],
        issued_at: iso(now - DAY),
        not_before: iso(now - DAY),
        expires_at: iso(now + 200 * DAY),
      }),
    });
    assert.equal(loaded.status, 200);
    getAppDb()
      .prepare(`DELETE FROM users WHERE github_login = ? COLLATE NOCASE`)
      .run(MIA.login);
    const inserted = getAppDb()
      .prepare(
        `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (?, ?, 0, ?)`,
      )
      .run(MIA.id, MIA.login, iso(now));
    REPOS.forEach((repo, index) => seed(repo, index + 1));

    const member = browser(app);
    const started = await member.send("GET", "/auth/github");
    const state = new URL(started.headers.get("location")!).searchParams.get(
      "state",
    );
    await member.send("GET", `/auth/github/callback?code=c&state=${state}`);

    await fn({
      admin,
      member,
      memberId: Number(inserted.lastInsertRowid),
      async bearer(token, path, method = "GET", body) {
        const response = await app.fetch(
          new Request(new URL(path, ORIGIN), {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "x-requested-with": "co-maintainer",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          address(),
        );
        return { status: response.status, text: await response.text() };
      },
      async setAccess(on) {
        const response = await admin.send("PUT", "/api/settings", {
          coMaintainerMcpAccess: on,
        });
        assert.equal(response.status, 200);
      },
    });
  } finally {
    await closeAppDb();
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
  }
}

async function newToken(user: Browser): Promise<string> {
  const response = await user.send("POST", "/api/account/mcp-token");
  assert.equal(response.status, 201, "New token");
  const { token } = (await response.json()) as { token: string };
  assert.ok(token, "New token gives the token");
  return token;
}

async function revoke(user: Browser): Promise<void> {
  const response = await user.send("DELETE", "/api/account/mcp-token");
  assert.equal(response.status, 204, "Revoke");
}

async function assertReads(
  server: Server,
  token: string,
  repo: string,
): Promise<void> {
  for (const path of reads(repo)) {
    const answer = await server.bearer(token, path);
    assert.equal(answer.status, 200, path);
  }
  const list = await server.bearer(token, reads(repo)[0]!);
  assert.ok(list.text.includes(`Broken thing in ${repo}`), list.text);
}

async function assertNotFound(
  server: Server,
  token: string,
  repo: string,
): Promise<void> {
  for (const path of reads(repo)) {
    const answer = await server.bearer(token, path);
    assert.equal(answer.status, 404, path);
    assert.ok(!answer.text.includes("Broken thing"), answer.text);
  }
}

async function assertRefused(server: Server, token: string): Promise<void> {
  for (const path of reads(SHARED)) {
    const answer = await server.bearer(token, path);
    assert.ok([401, 403].includes(answer.status), `${path} ${answer.status}`);
    assert.ok(!answer.text.includes("Broken thing"), answer.text);
  }
}

async function accountPage(user: Browser) {
  const response = await user.send("GET", "/settings/account");
  assert.equal(response.status, 200);
  const source = await response.text();
  const markup = source.replace(
    /<(script|style|template)\b[\s\S]*?<\/\1>/gi,
    " ",
  );
  return {
    source,
    words: markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    /** The opening tag of the button with this label. */
    button(label: string): string {
      const found = [
        ...markup.matchAll(/(<button\b[^>]*>)([\s\S]*?)<\/button>/g),
      ].find((match) => match[2]!.includes(label));
      assert.ok(found, `the Account page has no ${label} button`);
      return found[1]!;
    },
  };
}

const DISABLED = /\sdisabled(?=[\s=/>])/;

test("a member's token reads their GitHub list and public repositories, and gets 404 outside them", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const token = await newToken(server.member);
    await assertReads(server, token, SHARED);
    await assertReads(server, token, OPEN);
    await assertNotFound(server, token, SECRET);
    const other = await server.bearer(
      token,
      `/api/remote/mcp/findings/finding-2?repo=${SHARED}`,
    );
    assert.equal(other.status, 404, "a hidden finding through a seen repo");

    // An admin sees every repository, so their token does too.
    await assertReads(server, await newToken(server.admin), SECRET);
  });
});

test("a member whose GitHub link expired gets no private repository", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const token = await newToken(server.member);
    await assertReads(server, token, SHARED);

    github.refreshFails = true;
    getAppDb()
      .prepare(
        `UPDATE github_links SET access_expires_at = ? WHERE user_id = ?`,
      )
      .run(iso(Date.now() - DAY), server.memberId);

    await assertNotFound(server, token, SHARED);
    await assertNotFound(server, token, SECRET);
    await assertReads(server, token, OPEN);
  });
});

test("New token makes the old token fail at once and leaves other users' tokens", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const admins = await newToken(server.admin);
    assert.match((await accountPage(server.member)).words, /MCP token:\s*none/);

    const first = await newToken(server.member);
    await assertReads(server, first, SHARED);
    const second = await newToken(server.member);
    assert.notEqual(second, first);
    await assertRefused(server, first);
    await assertReads(server, second, SHARED);
    await assertReads(server, admins, SHARED);

    const page = await accountPage(server.member);
    assert.match(page.words, /MCP token:\s*created\s+\S/);
    assert.ok(!page.source.includes(second), "the token is shown only once");
    assert.doesNotMatch(page.button("New token"), DISABLED);
    assert.doesNotMatch(page.button("Revoke"), DISABLED);
  });
});

test("Revoke makes the token fail on the next request", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const token = await newToken(server.member);
    await assertReads(server, token, SHARED);
    await revoke(server.member);
    await assertRefused(server, token);
    assert.match((await accountPage(server.member)).words, /MCP token:\s*none/);
  });
});

test("Remove user makes their token fail on the next request", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const token = await newToken(server.member);
    await assertReads(server, token, SHARED);
    await assertReads(server, token, OPEN);
    const removed = await server.admin.send(
      "DELETE",
      `/api/users/${server.memberId}`,
    );
    assert.equal(removed.status, 204);
    await assertRefused(server, token);
    for (const path of reads(OPEN)) {
      const answer = await server.bearer(token, path);
      assert.ok([401, 403].includes(answer.status), `${path} ${answer.status}`);
    }
  });
});

test("with the server setting off the token is refused and the button is disabled", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const token = await newToken(server.member);
    await server.setAccess(false);

    for (const path of reads(SHARED)) {
      const answer = await server.bearer(token, path);
      assert.equal(answer.status, 403, path);
      assert.equal(JSON.parse(answer.text).error.message, OFF_ON_SERVER, path);
    }
    const page = await accountPage(server.member);
    assert.ok(page.words.includes(OFF_ON_PAGE), page.words);
    assert.match(page.button("New token"), DISABLED);

    await server.setAccess(true);
    const on = await accountPage(server.member);
    assert.ok(!on.words.includes(OFF_ON_PAGE), on.words);
    assert.doesNotMatch(on.button("New token"), DISABLED);
  });
});

test("a member's token changes nothing and does nothing but read", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    const token = await newToken(server.member);
    const calls: [string, string, unknown?][] = [
      ["POST", "/api/repos", { repo: "acme/new" }],
      ["PATCH", `/api/repos/${SHARED}`, { reviewScope: "incremental" }],
      ["DELETE", `/api/repos/${SHARED}`],
      ["POST", `/api/repos/${SHARED}/pulls/7/review`, {}],
      ["POST", "/api/findings/finding-1", { action: "dismiss" }],
      ["PUT", "/api/settings", { coMaintainerMcpAccess: false }],
      ["POST", "/api/remote-tokens", { name: "mine" }],
      ["POST", "/api/account/mcp-token"],
      ["DELETE", "/api/account/mcp-token"],
      // A remote review token's endpoints: the user token is `mcp:read` only.
      ["GET", `/api/remote/guides?repo=${SHARED}`],
    ];
    for (const [method, path, body] of calls) {
      const answer = await server.bearer(token, path, method, body);
      assert.ok(
        [401, 403].includes(answer.status),
        `${method} ${path} answered ${answer.status}`,
      );
    }
    await assertReads(server, token, SHARED);
  });
});

test("creating and revoking a token each write one audit log row", async () => {
  await withServer(async (server) => {
    await server.setAccess(true);
    type Row = Record<string, unknown> & { id: number; actor: string };
    let last = 0;
    const added = () => {
      const rows = getAppDb()
        .prepare(`SELECT * FROM audit_log WHERE id > ? ORDER BY id`)
        .all(last) as Row[];
      last = rows.at(-1)?.id ?? last;
      return rows;
    };
    added();

    const token = await newToken(server.member);
    const created = added();
    assert.equal(created.length, 1, "rows for New token");
    assert.equal(created[0]!.actor, MIA.login);
    assert.ok(!JSON.stringify(created).includes(token));

    await revoke(server.member);
    const revoked = added();
    assert.equal(revoked.length, 1, "rows for Revoke");
    assert.equal(revoked[0]!.actor, MIA.login);
  });
});
