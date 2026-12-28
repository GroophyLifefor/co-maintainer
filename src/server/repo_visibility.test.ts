/** A user who is not an admin sees only the repositories their linked GitHub
 * account can access, plus the public ones, in every list.
 *
 * GitHub is a stub behind `fetch`. It answers the user's own token (the
 * installation lists), the App (installation repositories) and an anonymous
 * read of one repository, each with the repository's `private` flag. Only the
 * clock of `Date` is moved, to age a stored list. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { writeUserConfig } from "../config.ts";
import { setTransientDelaysForTest } from "../github/client.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { insertFinding } from "../store/findings.ts";
import { insertJob, setJobStatus } from "../store/jobs.ts";
import { activateRepo } from "../store/repos.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv } from "../testing/runtime.ts";
import { createApp } from "./app.ts";

const root = isolateTestFile();
const MINUTE = 60_000;
const LOGIN = "mia";
const RETRY = "Could not check your access on GitHub. Retry.";
const INSTALLATIONS = [11, 22];

type Repo = { id: number; fullName: string; private: boolean; inst: number };

/** What GitHub holds: every repository, and the ones the user can access. */
const github = {
  repos: [] as Repo[],
  access: new Set<string>(),
  failing: false,
  calls: [] as { url: URL; token: string }[],
};

function addRepo(fullName: string, inst: number, isPrivate = true): void {
  const id = github.repos.length + 1;
  github.repos.push({ id, fullName, private: isPrivate, inst });
}

function repoBody(repo: Repo) {
  const [owner, name] = repo.fullName.split("/");
  return {
    id: repo.id,
    name,
    full_name: repo.fullName,
    private: repo.private,
    visibility: repo.private ? "private" : "public",
    owner: { login: owner },
    default_branch: "main",
  };
}

function pageOf<T>(url: URL, items: T[]): { items: T[]; init: ResponseInit } {
  const size = Number(url.searchParams.get("per_page") ?? 30);
  const page = Number(url.searchParams.get("page") ?? 1);
  const headers: Record<string, string> = {};
  if (page * size < items.length) {
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    // punctuation: code, the Link header puts a semicolon before rel
    headers.link = `<${next.href}>; rel="next"`;
  }
  return {
    items: items.slice((page - 1) * size, page * size),
    init: { headers },
  };
}

function installationBody(id: number) {
  const account = { login: id === 11 ? "acme" : "globex" };
  return { id, account: { ...account, type: "Organization" } };
}

async function fakeGithub(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const token = (request.headers.get("authorization") ?? "").replace(
    /^(bearer|token) /i,
    "",
  );
  const path = url.pathname;
  if (path === "/login/oauth/access_token") {
    return Response.json({
      access_token: "user-token",
      expires_in: 8 * 3600,
      refresh_token: "user-refresh",
      refresh_token_expires_in: 180 * 86_400,
    });
  }
  github.calls.push({ url, token });
  if (path === "/user") return Response.json({ id: 1001, login: LOGIN });
  if (path === "/user/installations") {
    if (github.failing) return new Response("down", { status: 502 });
    const page = pageOf(url, INSTALLATIONS.map(installationBody));
    return Response.json(
      { total_count: INSTALLATIONS.length, installations: page.items },
      page.init,
    );
  }
  const userRepos = /^\/user\/installations\/(\d+)\/repositories$/.exec(path);
  if (userRepos) {
    if (github.failing) return new Response("down", { status: 502 });
    const all = github.repos.filter(
      (repo) =>
        repo.inst === Number(userRepos[1]) && github.access.has(repo.fullName),
    );
    const page = pageOf(url, all.map(repoBody));
    return Response.json(
      { total_count: all.length, repositories: page.items },
      page.init,
    );
  }
  if (path === "/app/installations") {
    const page = pageOf(url, INSTALLATIONS.map(installationBody));
    return Response.json(page.items, page.init);
  }
  const appToken = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
  if (appToken) {
    return Response.json({
      token: `inst-${appToken[1]}`,
      expires_at: new Date(Date.now() + 60 * MINUTE).toISOString(),
    });
  }
  if (path === "/installation/repositories") {
    const all = github.repos.filter((repo) => token === `inst-${repo.inst}`);
    const page = pageOf(url, all.map(repoBody));
    return Response.json(
      { total_count: all.length, repositories: page.items },
      page.init,
    );
  }
  const one = /^\/repos\/([^/]+\/[^/]+)$/.exec(path);
  if (one) {
    const repo = github.repos.find((item) => item.fullName === one[1]);
    // A private repository does not exist for a caller without access to it.
    const sees =
      repo &&
      (!repo.private ||
        token === `inst-${repo.inst}` ||
        (token === "user-token" && github.access.has(repo.fullName)));
    if (sees) return Response.json(repoBody(repo));
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
}

const realFetch = globalThis.fetch;
globalThis.fetch = fakeGithub as typeof fetch;
setTransientDelaysForTest([]);
after(() => {
  globalThis.fetch = realFetch;
  setTransientDelaysForTest();
});

/** A review with one finding, so the repository shows up in every list. */
function seedRepo(repo: Repo): void {
  activateRepo(repo.fullName, repo.inst);
  const id = String(repo.id);
  insertJob({
    id: `job-${id}`,
    type: "review",
    repo: repo.fullName,
    prNumber: 7,
  });
  setJobStatus(`job-${id}`, "done");
  insertReview({
    id: `review-${id}`,
    repo: repo.fullName,
    prNumber: 7,
    jobId: `job-${id}`,
    headSha: "h",
    baseSha: "b",
    scope: "whole-pr",
    model: "m",
  });
  setReviewStatus(`review-${id}`, "posted", {
    findings_count: 1,
    open_count: 1,
    cost: 0.1,
    cost_status: "known",
  });
  insertFinding({
    id: `finding-${id}`,
    reviewId: `review-${id}`,
    severity: "P1",
    path: "src/a.ts",
    title: `Broken thing in ${repo.fullName}`,
    bodyMd: "b",
  });
}

type Page = { status: number; body: string };
type Get = (path: string) => Promise<Page>;
type World = { admin: Get; signIn: () => Promise<Get>; userId: number };

let worlds = 0;

/** A server with the `rbac` module, the password admin and one listed user
 * who is not an admin and signs in with GitHub. */
async function withServer(
  repos: [string, number, boolean?][],
  access: string[],
  fn: (world: World) => Promise<void>,
): Promise<void> {
  github.repos = [];
  github.access = new Set(access);
  github.failing = false;
  github.calls = [];
  for (const [name, inst, isPrivate] of repos) addRepo(name, inst, isPrivate);
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  setEnv("CM_APP_DB", join(root, `app-${++worlds}.db`));
  await openAppDb();
  try {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    await writeUserConfig({
      ai: "none",
      githubAppId: "1",
      githubAppPrivateKey: privateKey,
      githubOAuthClientId: "client-id",
      githubOAuthClientSecret: "client-secret",
    });
    const signer = makeTestSigner();
    const app = createApp({
      password: "pw",
      licenseKeys: signer.keys,
      auth: { password: true, github: true },
      githubOAuth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        allowedUser: LOGIN,
      },
    });
    const call = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`http://localhost${path}`, init));
    const as =
      (cookie: string): Get =>
      async (path) => {
        const response = await call(path, {
          headers: { cookie, accept: "text/html" },
        });
        return { status: response.status, body: await response.text() };
      };
    // punctuation: code, the first part of Set-Cookie is the pair
    const pair = (header: string) => header.split(";")[0]!;

    const json = {
      "content-type": "application/json",
      "x-requested-with": "co-maintainer",
    };
    const login = await call("/api/login", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ password: "pw" }),
    });
    const adminCookie = pair(login.headers.getSetCookie()[0]!);
    const now = Date.now();
    const day = 86_400_000;
    const loaded = await call("/api/license", {
      method: "POST",
      headers: { ...json, cookie: adminCookie },
      body: JSON.stringify({
        text: signer.sign({
          install_id: readInstallId(getAppDb()),
          modules: ["rbac"],
          issued_at: iso(now - day),
          not_before: iso(now - day),
          expires_at: iso(now + 200 * day),
        }),
      }),
    });
    assert.equal(loaded.status, 200);
    const inserted = getAppDb()
      .prepare(
        `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (1001, ?, 0, ?)`,
      )
      .run(LOGIN, iso(now));
    for (const repo of github.repos) seedRepo(repo);

    const signIn = async (): Promise<Get> => {
      const start = await call("/auth/github");
      const state = new URL(start.headers.get("location")!).searchParams.get(
        "state",
      );
      const back = await call(`/auth/github/callback?code=c&state=${state}`, {
        headers: { cookie: pair(start.headers.getSetCookie()[0]!) },
      });
      const session = back.headers
        .getSetCookie()
        .find((header) => header.startsWith("cm="));
      assert.ok(session, "the GitHub sign-in gave no session");
      return as(pair(session));
    };
    await fn({
      admin: as(adminCookie),
      signIn,
      userId: Number(inserted.lastInsertRowid),
    });
  } finally {
    await closeAppDb();
    mock.timers.reset();
  }
}

function assertShows(page: Page, repo: string, where: string): void {
  assert.equal(page.status, 200, where);
  assert.ok(page.body.includes(repo), `${where} does not show ${repo}`);
}

function assertHides(page: Page, repo: string, where: string): void {
  assert.equal(page.status, 200, where);
  assert.ok(!page.body.includes(repo), `${where} shows ${repo}`);
}

/** The home list's row of a repository. */
function rowOf(home: Page, repo: string): string {
  const row = home.body
    .split("<tr")
    .find((part) => part.includes(`href="/repos/${repo}"`));
  assert.ok(row, `the Repositories list has no row for ${repo}`);
  return row.split("</tr>")[0]!;
}

test("130 repositories of two installations are read page by page, not one by one", async () => {
  const repos: [string, number][] = [];
  for (let i = 0; i < 120; i++) repos.push([`acme/r${i}`, 11]);
  for (let i = 0; i < 10; i++) repos.push([`globex/r${i}`, 22]);
  const access = repos.map(([name]) => name);
  await withServer(repos, access, async ({ signIn }) => {
    const get = await signIn();
    const home = await get("/");
    assertShows(home, "acme/r119", "Repositories");
    assertShows(home, "globex/r9", "Repositories");

    const mine = github.calls.filter((call) => call.token === "user-token");
    const lists = mine.filter(
      (call) => call.url.pathname === "/user/installations",
    );
    const pages = mine.filter((call) =>
      /^\/user\/installations\/\d+\/repositories$/.test(call.url.pathname),
    );
    assert.equal(lists.length, 1, "GET /user/installations");
    assert.deepEqual(
      pages
        .map(
          (call) =>
            `${call.url.pathname.split("/")[3]} page ${call.url.searchParams.get("page") ?? 1} of ${call.url.searchParams.get("per_page")}`,
        )
        .sort(),
      ["11 page 1 of 100", "11 page 2 of 100", "22 page 1 of 100"],
    );
    const perRepo = mine.filter((call) =>
      call.url.pathname.startsWith("/repos/"),
    );
    assert.equal(perRepo.length, 0, "a call per repository was made");
  });
});

const TWO: [string, number, boolean?][] = [
  ["acme/shared", 11],
  ["acme/secret", 11],
];

/** Makes the user lead a team of everything `acme` owns, so Usage opens for
 * them: it needs `cost.view` on a repository. */
function leadAcme(userId: number): void {
  const db = getAppDb();
  db.prepare(
    `INSERT INTO teams (id, name, created_at) VALUES (1, 'acme', ?)`,
  ).run(iso(Date.now()));
  db.prepare(
    `INSERT INTO team_repos (team, kind, value) VALUES (1, 'org', 'acme')`,
  ).run();
  db.prepare(
    `INSERT INTO team_sources (team, kind, value, role) VALUES (1, 'user', ?, 'lead')`,
  ).run(String(userId));
}

test("a private repository outside the list is absent everywhere and answers 404", async () => {
  await withServer(TWO, ["acme/shared"], async ({ signIn, userId }) => {
    leadAcme(userId);
    const get = await signIn();
    for (const path of [
      "/",
      "/findings",
      "/activity",
      "/usage",
      "/usage/export.csv",
      "/api/activity",
      "/api/analytics",
      "/api/search",
    ]) {
      const page = await get(path);
      assertHides(page, "acme/secret", path);
      assertShows(page, "acme/shared", path);
    }
    // Asking for the repository by name in a filter shows nothing of it.
    for (const path of ["/findings", "/activity", "/api/activity"]) {
      const page = await get(`${path}?repo=acme%2Fsecret`);
      assert.ok(
        !page.body.includes("Broken thing in acme/secret") &&
          !page.body.includes("/repos/acme/secret/pulls/7"),
        `${path} filtered to acme/secret shows its rows`,
      );
    }
    for (const path of [
      "/repos/acme/secret",
      "/repos/acme/secret/pulls",
      "/repos/acme/secret/pulls/7",
      "/repos/acme/secret/findings",
    ]) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal((await get("/repos/acme/shared")).status, 200);
  });
});

test("a public repository is listed although the user's list does not have it", async () => {
  const repos: [string, number, boolean?][] = [
    ...TWO,
    ["acme/open", 11, false],
  ];
  await withServer(repos, ["acme/shared"], async ({ signIn }) => {
    const get = await signIn();
    const home = await get("/");
    assertShows(home, "acme/open", "Repositories");
    assertHides(home, "acme/secret", "Repositories");
    assert.equal((await get("/repos/acme/open")).status, 200);
  });
});

test("a failed refresh keeps a 50 minute old list and hides a 61 minute old one", async () => {
  const repos: [string, number, boolean?][] = [
    ...TWO,
    ["acme/open", 11, false],
  ];
  await withServer(repos, ["acme/shared"], async ({ signIn, userId }) => {
    leadAcme(userId);
    const get = await signIn();
    assertShows(await get("/"), "acme/shared", "Repositories");
    github.failing = true;

    mock.timers.tick(50 * MINUTE);
    const young = await get("/");
    assertShows(young, "acme/shared", "Repositories at 50 minutes");
    assert.ok(!young.body.includes(RETRY), "retry message at 50 minutes");

    mock.timers.tick(11 * MINUTE);
    const old = await get("/");
    assertHides(old, "acme/shared", "Repositories at 61 minutes");
    assertShows(old, "acme/open", "Repositories at 61 minutes");
    assert.ok(old.body.includes(RETRY), "no retry message at 61 minutes");
    assert.equal((await get("/repos/acme/shared")).status, 404);
    for (const path of ["/findings", "/activity", "/usage"]) {
      assertHides(await get(path), "acme/shared", path);
    }

    github.failing = false;
    mock.timers.tick(61 * MINUTE);
    assertShows(
      await get("/"),
      "acme/shared",
      "Repositories once GitHub is up",
    );
  });
});

test("a repository removed on GitHub is gone at the next hourly refresh", async () => {
  await withServer(TWO, ["acme/shared", "acme/secret"], async ({ signIn }) => {
    const get = await signIn();
    assertShows(await get("/"), "acme/secret", "Repositories");
    github.access.delete("acme/secret");
    mock.timers.tick(61 * MINUTE);
    const home = await get("/");
    assertHides(home, "acme/secret", "Repositories after an hour");
    assertShows(home, "acme/shared", "Repositories after an hour");
    assert.equal((await get("/repos/acme/secret")).status, 404);
  });
});

test("an admin without a linked account sees every repository", async () => {
  await withServer(TWO, [], async ({ admin }) => {
    for (const path of ["/", "/findings", "/activity", "/usage"]) {
      const page = await admin(path);
      assertShows(page, "acme/shared", path);
      assertShows(page, "acme/secret", path);
    }
    assert.equal((await admin("/repos/acme/secret")).status, 200);
  });
});

test("Your role is Lead for a repository of a team the user leads, Member otherwise", async () => {
  const repos: [string, number, boolean?][] = [
    ["acme/led", 11],
    ["acme/joined", 11],
    ["acme/other", 11],
  ];
  const access = repos.map(([name]) => name);
  await withServer(repos, access, async ({ signIn, userId }) => {
    const db = getAppDb();
    for (const [team, role, repo] of [
      [1, "lead", "acme/led"],
      [2, "member", "acme/joined"],
    ] as const) {
      db.prepare(
        `INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)`,
      ).run(team, `team ${team}`, iso(Date.now()));
      db.prepare(
        `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
      ).run(team, repo);
      db.prepare(
        `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, ?)`,
      ).run(team, String(userId), role);
    }
    const get = await signIn();
    const home = await get("/");
    for (const column of [
      "Repository",
      "Reviews (30d)",
      "Open failures",
      "Your role",
    ]) {
      assert.match(
        home.body,
        new RegExp(`<th[^>]*>[^]{0,200}?${column.replace(/[()]/g, "\\$&")}`),
      );
    }
    assert.match(rowOf(home, "acme/led"), />Lead</);
    assert.match(rowOf(home, "acme/joined"), />Member</);
    assert.match(rowOf(home, "acme/other"), />Member</);
  });
});
