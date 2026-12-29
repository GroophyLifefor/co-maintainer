/** Pins what `authorize` does for each kind of request: the answer (status,
 * headers and whole body), the order the session, the visibility and the
 * GitHub access are read in, and what it leaves for the pages and the lists.
 * The expected values are in `permit_steps.expected.json`. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { authorize, type PermitDeps } from "./permit.ts";
import { allows, inPermitScope, viewer } from "./allows.ts";
import { createSession, verifySession } from "./auth.ts";
import { forbidden, notFound } from "./pages/layout.ts";
import { renderAccessCheck } from "./pages/home.ts";
import { linkGithub } from "../services/github_account.ts";
import { userAccess } from "../services/repo_access.ts";
import { setTransientDelaysForTest } from "../github/client.ts";
import { PERMISSIONS } from "../../ee/rbac/permissions.ts";
import { bindLicense, readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { repoView, seesCost } from "../util/repo_scope.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv, tempDirSync } from "../testing/runtime.ts";

isolateTestFile();

const EXPECTED = new URL("./permit_steps.expected.json", import.meta.url);
const DAY = 86_400_000;

const TEAM = "acme/widgets";
const OTHER = "acme/gadgets";
const HIDDEN = "acme/secret";
const VISIBLE = new Set([TEAM, OTHER]);
const CLIENT = { clientId: "id", clientSecret: "secret" };

/** `mia` is a Member, `lee` leads the team of `TEAM`, `ada` is an admin and
 * `nobody` has a session and no user. */
function addUsers(): number {
  const db = getAppDb();
  const user = db.prepare(
    `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, ?, ?) RETURNING id`,
  );
  const now = new Date().toISOString();
  user.get("mia", 0, now);
  user.get("ada", 1, now);
  const lead = user.get("lee", 0, now) as { id: number };
  const team = db
    .prepare(`INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`)
    .get("core", now) as { id: number };
  db.prepare(
    `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
  ).run(team.id, TEAM);
  db.prepare(
    `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, 'lead')`,
  ).run(team.id, String(lead.id));
  return team.id;
}

type Asked = {
  who: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
};

/** An HTML answer by the renderer that writes exactly the same bytes in this
 * request, so a change of the page's style does not change the expected file. */
async function pageName(
  body: string,
  login: string,
  path: string,
): Promise<string> {
  const pages = {
    "forbidden page": forbidden(login, "Your role does not allow this."),
    "repository not found page": notFound(
      login,
      "That repository is not on this server.",
      undefined,
    ),
    "path not found page": notFound(login, `Nothing is at ${path}.`, undefined),
    "access check page": renderAccessCheck(),
  };
  for (const [name, page] of Object.entries(pages)) {
    if ((await page.text()) === body) return name;
  }
  return assert.fail(`an unknown page for ${login} at ${path}`);
}

async function bodyOf(response: Response, login: string, path: string) {
  const text = await response.text();
  if (response.headers.get("content-type")?.startsWith("text/html")) {
    return await pageName(text, login, path);
  }
  return text.replace(/"requestId":"[^"]+"/, '"requestId":"<id>"');
}

/** Everything one call to `authorize` did. */
async function ask(deps: PermitDeps, asked: Asked, events: string[]) {
  const url = new URL(`http://localhost${asked.path}`);
  const request = new Request(url, {
    method: asked.method ?? "GET",
    headers: asked.headers,
  });
  events.length = 0;
  return await inPermitScope(async () => {
    const response = await authorize(
      request,
      url,
      async () => {
        events.push("session");
        return asked.who === "" ? undefined : asked.who;
      },
      deps,
    );
    const view = repoView();
    const reads = viewer();
    return {
      events: [...events],
      response: response && {
        status: response.status,
        headers: [...response.headers].map(([name, value]) => [
          name,
          // No semicolon in the expected file: the punctuation check.
          ...value.split(/;/),
        ]),
        body: await bodyOf(response, asked.who, url.pathname),
      },
      view: view && {
        ...view,
        visible: [...view.visible],
        led: [...view.led],
        costs: [...view.costs],
      },
      viewer: reads && [await reads(TEAM), await reads(HIDDEN)],
      allows: PERMISSIONS.map(({ name }) => name).filter((name) =>
        allows(name, HIDDEN),
      ),
      seesHiddenCost: seesCost(HIDDEN),
    };
  });
}

test("authorize answers as before, step by step", async (t) => {
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  try {
    await openAppDb();
    for (const repo of [TEAM, OTHER, HIDDEN]) activateRepo(repo, 9);
    const signer = makeTestSigner();
    const events: string[] = [];
    const deps: PermitDeps = {
      licenseKeys: signer.keys,
      sees: (user, repo) => {
        events.push(`sees ${user.id} ${repo}`);
        return VISIBLE.has(repo.toLowerCase());
      },
      publicRepos: async () => new Set(),
    };
    const seen: Record<string, unknown> = {};
    const record = async (name: string, asked: Asked, using = deps) => {
      assert.ok(!(name in seen), `two answers named ${name}`);
      seen[name] = await ask(using, asked, events);
    };

    await record("open path", { who: "mia", path: "/api/health" });
    await record("token sync without rbac", {
      who: "",
      method: "POST",
      path: `/api/remote/repos/${TEAM}/sync`,
    });
    await record("no session without rbac", { who: "", path: "/" });
    await record("session without rbac", { who: "mia", path: "/" });

    const now = Date.now();
    const bound = bindLicense(
      getAppDb(),
      signer.sign({
        install_id: readInstallId(getAppDb()),
        modules: ["rbac"],
        issued_at: iso(now - DAY),
        not_before: iso(now - DAY),
        expires_at: iso(now + 200 * DAY),
      }),
      now,
      signer.keys,
    );
    assert.ok(bound.ok);
    const team = addUsers();

    await record("token sync with rbac", {
      who: "",
      method: "POST",
      path: `/api/remote/repos/${TEAM}/sync`,
    });
    await record("no session", { who: "", path: "/" });
    for (const who of ["mia", "lee", "ada", "nobody"]) {
      for (const [method, path] of [
        ["GET", "/"],
        ["GET", "/nothing-here"],
        ["GET", "/api/nothing-here"],
        ["GET", `/api/repos/${TEAM}`],
        ["GET", `/api/repos/${HIDDEN}`],
        ["PATCH", `/api/repos/${TEAM}`],
        ["PATCH", `/api/repos/${HIDDEN}`],
        ["GET", "/usage"],
        ["GET", "/api/usage"],
        ["GET", "/settings"],
        ["GET", "/api/teams"],
        ["POST", `/api/teams/${team}/members`],
        ["POST", "/api/activity/dismiss"],
        ["GET", "/api/search?q=a"],
      ] as const) {
        await record(`${who} ${method} ${path}`, { who, method, path });
      }
    }

    // A linked account whose list GitHub has not answered yet.
    getAppDb().exec(
      "UPDATE users SET github_id = 1001 WHERE github_login = 'mia'",
    );
    const mia = getAppDb()
      .prepare("SELECT id FROM users WHERE github_login = 'mia'")
      .get() as { id: number };
    await linkGithub(
      mia.id,
      { id: 1001, login: "mia" },
      { accessToken: "user-token" },
    );
    setTransientDelaysForTest([]);
    t.mock.method(globalThis, "fetch", async () => {
      events.push("github");
      return new Response("down", { status: 502 });
    });

    // The Repositories list of a browser before GitHub has answered, and a
    // script asking for the same, with no visibility given.
    const github: PermitDeps = {
      licenseKeys: signer.keys,
      githubOAuth: CLIENT,
      publicRepos: async () => {
        events.push("publicRepos");
        return new Set([OTHER]);
      },
    };
    await record(
      "access check",
      { who: "mia", path: "/", headers: { "sec-fetch-mode": "navigate" } },
      github,
    );
    // Waits for the read that the access check started.
    await userAccess(mia.id, CLIENT);
    await record("linked script", { who: "mia", path: "/" }, github);

    const kept = await createSession("mia");
    await record("session kept with rbac", {
      who: "mia",
      path: "/",
      headers: { authorization: `Bearer ${kept.token}` },
    });
    assert.ok(await verifySession(kept.token));

    // Round trip: a field that is undefined is left out of the file.
    const text = `${JSON.stringify(seen, null, 2)}\n`;
    if (process.env.UPDATE_EXPECTED) writeFileSync(EXPECTED, text);
    assert.deepEqual(
      JSON.parse(text),
      JSON.parse(readFileSync(EXPECTED, "utf8")),
    );

    // A server that lost the module ends the session of a user who is not an
    // admin, and keeps an admin's.
    t.mock.timers.enable({ apis: ["Date"], now: now + 240 * DAY });
    for (const [who, stays] of [
      ["mia", false],
      ["ada", true],
    ] as const) {
      const session = await createSession(who);
      const answer = await ask(
        deps,
        {
          who,
          path: "/",
          headers: { authorization: `Bearer ${session.token}` },
        },
        events,
      );
      assert.equal(answer.response, undefined);
      assert.equal(!!(await verifySession(session.token)), stays, who);
    }
  } finally {
    await closeAppDb();
  }
});
