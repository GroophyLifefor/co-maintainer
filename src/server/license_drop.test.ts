/** A license that loses the `rbac` module leaves sign-in open to admins only,
 * keeps every user and team record, and leaves reviews alone.
 *
 * The server starts with the module. `octo-owner` (the allowed GitHub account),
 * `ada-admin` and the password sign-in are admins, `mia-dev` is a Member and
 * `lee-lead` leads a team. GitHub is a stand-in that replaces `fetch`, so
 * nothing leaves the machine. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { createApp, type App } from "./app.ts";
import { writeUserConfig } from "../config.ts";
import { registerHandler } from "../services/jobs.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { listJobs } from "../store/jobs.ts";
import { activateRepo, markKnowledgeBuilt } from "../store/repos.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

const root = isolateTestFile();

const DAY = 86_400_000;
const PASSWORD = "correct-horse";
const ORIGIN = "http://localhost";
const REPO = "acme/widgets";
const SECRET = "hook-secret";
const CRON = "0 3 * * *";

const REFUSED = "Roles need an Enterprise license. Ask an admin.";
const NOTE =
  "Roles are off: the license has no rbac module. Users and teams are kept.";

/** The pages an admin could be told on. */
const ADMIN_PAGES = [
  "/",
  "/settings",
  "/settings/users",
  "/settings/roles",
  "/settings/sign-in",
  "/settings/license",
];

type Account = { id: number; login: string };

const OWNER = { id: 501, login: "octo-owner" };
const ADA = { id: 502, login: "ada-admin" };
const MIA = { id: 601, login: "mia-dev" };
const LEE = { id: 602, login: "lee-lead" };
const STRANGER = { id: 999, login: "some-stranger" };

/** GitHub's side of the user sign-in. */
const github = {
  account: OWNER as Account,
  codes: new Map<string, Account>(),
  tokens: new Map<string, Account>(),
  issued: 0,
};

async function fakeGithub(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname === "/login/oauth/access_token") {
    const text = await request.text();
    const params = new URLSearchParams(url.search);
    const fields: Record<string, string> = text.startsWith("{")
      ? JSON.parse(text)
      : Object.fromEntries(new URLSearchParams(text));
    const account = github.codes.get(fields.code ?? params.get("code") ?? "");
    if (!account) return Response.json({ error: "bad_verification_code" });
    const token = `ghu_token_${++github.issued}`;
    github.tokens.set(token, account);
    return Response.json({ access_token: token, token_type: "bearer" });
  }
  if (url.hostname === "api.github.com" && url.pathname === "/user") {
    const token = (request.headers.get("authorization") ?? "").split(" ").pop();
    const account = github.tokens.get(token ?? "");
    if (account) return Response.json(account);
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

/** What a person reads on the page. */
function words(html: string): string {
  return html
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

/** One browser: it keeps the cookies the server sets. */
function browser(app: App) {
  const cookies = new Map<string, string>();
  const send = async (method: string, path: string, body?: unknown) => {
    const headers = new Headers({
      "content-type": "application/json",
      "x-requested-with": "co-maintainer",
    });
    // punctuation: code, a Cookie header separates its pairs with a semicolon
    const jar = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (jar) headers.set("cookie", jar);
    const response = await app.fetch(
      new Request(new URL(path, ORIGIN), {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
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
  };
  /** The words of a page after its redirects. */
  const open = async (path: string) => {
    let response = await send("GET", path);
    for (let hop = 0; hop < 5 && response.status >= 300; hop++) {
      if (response.status >= 400) break;
      response = await send("GET", response.headers.get("location") ?? "/");
    }
    return words(await response.text());
  };
  const signedIn = async () => (await send("GET", "/api/repos")).status === 200;
  return { send, open, signedIn };
}

type Browser = ReturnType<typeof browser>;

type Server = {
  app: App;
  /** Signs in with GitHub in a new browser, and says what it ended on. */
  github(account: Account): Promise<{ user: Browser; page: string }>;
  password(): Promise<Browser>;
  /** Loads a license holding `modules`, as the License page does. */
  license(modules: string[]): Promise<void>;
};

async function withServer(
  fn: (server: Server) => Promise<void>,
  /** The module the server starts with, or none for a server never licensed. */
  licensed = true,
): Promise<void> {
  const previous = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", join(mkdtempSync(join(root, "db-")), "app.db"));
  github.codes.clear();
  github.tokens.clear();
  try {
    await openAppDb();
    await writeUserConfig({
      auth: "pat",
      githubPat: "server-token",
      ai: "openrouter",
      token: "server-key",
      highModel: "config/high",
      lowModel: "config/low",
      githubWebhookSecret: SECRET,
      githubOAuthAllowedUser: OWNER.login,
    });
    // Nothing here runs a job, the tests only look at what was queued.
    for (const type of ["init", "remake", "review"]) {
      registerHandler(type, { run: () => Promise.resolve() });
    }
    activateRepo(REPO, 9);
    markKnowledgeBuilt(REPO, "abc123");
    const signer = makeTestSigner();
    const app = createApp({
      password: PASSWORD,
      auth: { password: true, github: true },
      githubOAuth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        allowedUser: OWNER.login,
      },
      licenseKeys: signer.keys,
      sees: () => true,
    });
    const password = async () => {
      const user = browser(app);
      const answer = await user.send("POST", "/api/login", {
        password: PASSWORD,
      });
      assert.equal(answer.status, 200, "password sign-in");
      return user;
    };
    let loads = 0;
    const license = async (modules: string[]) => {
      const admin = await password();
      const now = Date.now();
      const answer = await admin.send("POST", "/api/license", {
        text: signer.sign({
          id: `lic-${++loads}`,
          install_id: readInstallId(getAppDb()),
          modules,
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        }),
        confirm: true,
      });
      assert.equal(answer.status, 200, await answer.text());
    };
    if (licensed) {
      await license(["rbac"]);
      addPeople();
    }
    await fn({
      app,
      password,
      license,
      github: async (account) => {
        github.account = account;
        const user = browser(app);
        const started = await user.send("GET", "/auth/github");
        const authorize = new URL(
          started.headers.get("location") ?? "",
          ORIGIN,
        );
        const back = new URL(authorize.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set(
          "state",
          authorize.searchParams.get("state") ?? "",
        );
        const code = `code-${github.codes.size + 1}`;
        github.codes.set(code, account);
        back.searchParams.set("code", code);
        const page = await user.open(back.pathname + back.search);
        return { user, page };
      },
    });
  } finally {
    await closeAppDb();
    if (previous === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", previous);
  }
}

/** `ada-admin`, `mia-dev` and `lee-lead`, and the team `lee-lead` leads. */
function addPeople(): void {
  const db = getAppDb();
  const add = (account: Account, admin: number) =>
    (
      db
        .prepare(
          `INSERT INTO users (github_id, github_login, is_admin, created_at) VALUES (?, ?, ?, ?) RETURNING id`,
        )
        .get(account.id, account.login, admin, "2027-01-01T00:00:00Z") as {
        id: number;
      }
    ).id;
  add(ADA, 1);
  const mia = add(MIA, 0);
  const lee = add(LEE, 0);
  const team = (
    db
      .prepare(
        `INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`,
      )
      .get("core", "2027-01-01T00:00:00Z") as { id: number }
  ).id;
  db.prepare(
    `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
  ).run(team, REPO);
  const source = db.prepare(
    `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, ?)`,
  );
  source.run(team, String(mia), "member");
  source.run(team, String(lee), "lead");
}

/** The columns of each record that a sign-in has no reason to change. */
function records() {
  const all = (sql: string) =>
    getAppDb()
      .prepare(sql)
      .all()
      .map((row) => ({ ...(row as object) }));
  return {
    users: all(
      `SELECT id, github_id, github_login, is_admin, created_at FROM users ORDER BY id`,
    ),
    teams: all(`SELECT * FROM teams ORDER BY id`),
    repos: all(`SELECT * FROM team_repos ORDER BY team, kind, value`),
    sources: all(`SELECT * FROM team_sources ORDER BY team, kind, value`),
    links: all(
      `SELECT user_id, github_id, github_login FROM github_links ORDER BY user_id`,
    ),
  };
}

async function assertRefused(server: Server, account: Account): Promise<void> {
  const { user, page } = await server.github(account);
  assert.ok(page.includes(REFUSED), `${account.login} reads why: ${page}`);
  assert.equal(await user.signedIn(), false, `${account.login} has a session`);
}

async function assertAdmin(user: Browser, who: string): Promise<void> {
  assert.equal(await user.signedIn(), true, `${who} is signed in`);
  assert.equal(await user.signedIn(), true, `${who} stays signed in`);
  const saved = await user.send("PATCH", `/api/repos/${REPO}`, {
    remakeCron: CRON,
  });
  assert.equal(saved.status, 200, `${who} saves: ${await saved.text()}`);
}

/** The pages of ADMIN_PAGES that carry the note. */
async function noted(admin: Browser): Promise<string[]> {
  const found: string[] = [];
  for (const path of ADMIN_PAGES) {
    if ((await admin.open(path)).includes(NOTE)) found.push(path);
  }
  return found;
}

test("with the module off only admins sign in, with GitHub or the password", async () => {
  await withServer(async (server) => {
    await server.license(["sso"]);
    await assertRefused(server, MIA);
    await assertRefused(server, LEE);
    await assertRefused(server, STRANGER);
    for (const account of [OWNER, ADA]) {
      const { user } = await server.github(account);
      await assertAdmin(user, account.login);
    }
    await assertAdmin(await server.password(), "the password sign-in");
  });
});

test("the allowed GitHub account is refused too once it is not an admin", async () => {
  await withServer(async (server) => {
    getAppDb()
      .prepare(`UPDATE users SET is_admin = 0 WHERE github_login = ?`)
      .run(OWNER.login);
    await server.license(["sso"]);
    await assertRefused(server, OWNER);
  });
});

test("a session a Member or a Team lead had ends when the module goes", async () => {
  await withServer(async (server) => {
    const mia = (await server.github(MIA)).user;
    const lee = (await server.github(LEE)).user;
    assert.equal(await mia.signedIn(), true);
    assert.equal(await lee.signedIn(), true);
    await server.license(["sso"]);
    assert.equal(await mia.signedIn(), false, "the Member's old session");
    assert.equal(await lee.signedIn(), false, "the Team lead's old session");
  });
});

test("a license long expired leaves sign-in to admins", async (t: TestContext) => {
  await withServer(async (server) => {
    // 40 days after the end of the 200 day license: the free product.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 240 * DAY });
    try {
      await assertRefused(server, MIA);
      await assertAdmin((await server.github(ADA)).user, ADA.login);
      await assertAdmin(await server.password(), "the password sign-in");
    } finally {
      t.mock.timers.reset();
    }
  });
});

test("the module goes and comes back with every record and role as it was", async () => {
  await withServer(async (server) => {
    for (const account of [OWNER, ADA, MIA, LEE]) await server.github(account);
    const before = records();
    assert.equal(before.links.length, 4);

    await server.license(["sso"]);
    assert.deepEqual(records(), before, "after the drop");
    await assertRefused(server, MIA);
    await assertRefused(server, LEE);
    await server.github(ADA);
    assert.deepEqual(records(), before, "after sign-ins with the module off");

    await server.license(["rbac"]);
    assert.deepEqual(records(), before, "after the module is back");
    const mia = (await server.github(MIA)).user;
    const lee = (await server.github(LEE)).user;
    const change = async (user: Browser) =>
      (await user.send("PATCH", `/api/repos/${REPO}`, { remakeCron: CRON }))
        .status;
    assert.equal(await change(mia), 403, "Member again");
    assert.equal(await change(lee), 200, "Team lead again");
    await assertAdmin((await server.github(ADA)).user, ADA.login);
  });
});

test("a webhook delivery is reviewed and Sync runs while the module is off", async () => {
  await withServer(async (server) => {
    await server.license(["sso"]);
    const body = JSON.stringify({
      action: "opened",
      number: 3,
      pull_request: {
        number: 3,
        draft: false,
        user: { login: MIA.login, type: "User" },
        additions: 4,
        deletions: 1,
        changed_files: 1,
      },
      repository: { full_name: REPO },
      installation: { id: 9 },
    });
    const delivered = await server.app.fetch(
      new Request(`${ORIGIN}/github/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "delivery-off-1",
          "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
        },
        body,
      }),
    );
    assert.ok(delivered.status < 300, `delivery ${delivered.status}`);
    const reviews = listJobs({}).filter((job) => job.type === "review");
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.pr_number, 3);

    const admin = await server.password();
    const sync = await admin.send("POST", `/api/repos/${REPO}/remake`, {});
    assert.equal(sync.status, 200, await sync.text());
  });
});

test("the admin note shows only while records exist and the module is off", async () => {
  await withServer(async (server) => {
    const on = await server.password();
    assert.deepEqual(await noted(on), [], "with the module");
    await server.license(["sso"]);
    const off = await server.password();
    assert.notDeepEqual(await noted(off), [], "records and no module");
    await server.license(["rbac"]);
    assert.deepEqual(await noted(await server.password()), [], "module back");
  });
  await withServer(async (server) => {
    assert.deepEqual(await noted(await server.password()), [], "no license");
    await server.license(["sso"]);
    assert.deepEqual(await noted(await server.password()), [], "no records");
    const { user } = await server.github(OWNER);
    assert.equal(await user.signedIn(), true, "the allowed account signs in");
  }, false);
});
