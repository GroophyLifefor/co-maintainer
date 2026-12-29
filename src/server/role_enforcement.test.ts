/** With the `rbac` module the server refuses what the user's role does not
 * allow, and without it everything works as before.
 *
 * What this test expects of `createApp`: a `sees` dependency, the visibility
 * input of `ee/rbac/can.ts`, saying whether a user can see a repository. A
 * signed in session belongs to the user whose GitHub login it carries. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, type App } from "./app.ts";
import { createSession } from "./auth.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import { registerHandler } from "../services/jobs.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { insertJob, listJobs, setJobStatus } from "../store/jobs.ts";
import { activateRepo, deactivateRepo, getRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

isolateTestFile();

const PASSWORD = "role-enforcement-test";
const DAY = 86_400_000;
const REFUSAL = "Your role does not allow this.";

/** The team's repository, one outside the team that is visible, and one the
 * users cannot see. */
const TEAM = "acme/widgets";
const OTHER = "acme/gadgets";
const HIDDEN = "acme/secret";
const NOWHERE = "acme/nothing";
const VISIBLE = new Set([TEAM, OTHER]);

type Who = "admin" | "member" | "lead";

type Call = (
  who: Who,
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; text: string }>;

function request(
  app: App,
  token: string | undefined,
  method: string,
  path: string,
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

/** Adds a user who is not an admin and returns the id. */
function addUser(login: string): number {
  const row = getAppDb()
    .prepare(
      `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, 0, ?) RETURNING id`,
    )
    .get(login, new Date().toISOString()) as { id: number };
  return row.id;
}

/** `mia` is a Member, `lee` leads the team that holds `TEAM`. */
function addTeam(): void {
  addUser("mia");
  const lead = addUser("lee");
  const db = getAppDb();
  const team = db
    .prepare(`INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`)
    .get("core", new Date().toISOString()) as { id: number };
  db.prepare(
    `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
  ).run(team.id, TEAM);
  db.prepare(
    `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, 'lead')`,
  ).run(team.id, String(lead));
}

/** A dashboard with a license holding `modules`, or none at all. */
async function withServer(
  modules: string[] | undefined,
  fn: (call: Call) => Promise<void>,
  /** Leaves `sees` out, so the server answers it the way it does in use. */
  github = false,
): Promise<void> {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({
        auth: "gh",
        ai: "openrouter",
        token: "server-key",
        highModel: "config/high",
        lowModel: "config/low",
      });
      // Nothing here runs a job, the tests only look at what was queued.
      for (const type of ["init", "remake", "review"]) {
        registerHandler(type, { run: () => Promise.resolve() });
      }
      for (const repo of [TEAM, OTHER, HIDDEN]) activateRepo(repo, 9);
      const signer = makeTestSigner();
      const deps = {
        password: PASSWORD,
        licenseKeys: signer.keys,
        ...(github
          ? {}
          : { sees: (_user: unknown, repo: string) => VISIBLE.has(repo) }),
      };
      const app = createApp(deps);
      const login = await request(app, undefined, "POST", "/api/login", {
        password: PASSWORD,
      });
      const admin = (await login.json()).token as string;
      if (modules) {
        const now = Date.now();
        const file = signer.sign({
          install_id: readInstallId(getAppDb()),
          modules,
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        });
        const loaded = await request(app, admin, "POST", "/api/license", {
          text: file,
        });
        assert.equal(loaded.status, 200, await loaded.text());
      }
      // Only the module makes users. What a server that lost it does with
      // them is in `license_drop.test.ts`.
      if (modules?.includes("rbac")) addTeam();
      const tokens: Record<Who, string> = {
        admin,
        member: (await createSession("mia")).token,
        lead: (await createSession("lee")).token,
      };
      await fn(async (who, method, path, body) => {
        const response = await request(app, tokens[who], method, path, body);
        return { status: response.status, text: await response.text() };
      });
    } finally {
      await closeAppDb();
    }
  });
}

const CRON = "0 3 * * *";

/** Everything a refused request could have written. */
function written() {
  return {
    config: JSON.stringify(readConfig()),
    jobs: listJobs({}).map((job) => `${job.id}:${job.status}`),
    repos: [TEAM, OTHER, HIDDEN].map((repo) => getRepo(repo)),
  };
}

async function refused(
  call: Call,
  who: Who,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const before = written();
  const answer = await call(who, method, path, body);
  assert.equal(answer.status, 403, `${method} ${path}: ${answer.text}`);
  assert.equal(
    JSON.parse(answer.text).error.message,
    REFUSAL,
    `${method} ${path}`,
  );
  assert.deepEqual(written(), before, `${method} ${path} wrote something`);
}

function failedSync(): string {
  const id = crypto.randomUUID();
  insertJob({ id, type: "remake", repo: TEAM });
  setJobStatus(id, "failed");
  return `job:${id}`;
}

test("a Member gets 403 on every change and nothing is written", async () => {
  await withServer(["rbac"], async (call) => {
    const base = `/api/repos/${TEAM}`;
    const failed = failedSync();
    await refused(call, "member", "PATCH", base, { remakeCron: CRON });
    await refused(call, "member", "POST", `${base}/remake`, {});
    await refused(call, "member", "DELETE", `${base}/knowledge`);
    await refused(call, "member", "DELETE", "/api/knowledge");
    await refused(call, "member", "POST", `${base}/pulls/7/review`, {});
    await refused(call, "member", "POST", "/api/activity/retry", {
      keys: [failed],
    });
    await refused(call, "member", "PUT", "/api/settings", {
      token: "a-new-model-key",
    });
  });
});

test("a Member can still read a repository they can see", async () => {
  await withServer(["rbac"], async (call) => {
    for (const path of [`/repos/${TEAM}`, `/repos/${OTHER}/knowledge`]) {
      assert.equal((await call("member", "GET", path)).status, 200, path);
    }
  });
});

test("a refused server setting page answers 403 with the message", async () => {
  await withServer(["rbac"], async (call) => {
    const page = await call("member", "GET", "/settings/license");
    assert.equal(page.status, 403);
    assert.ok(page.text.includes(REFUSAL), "the page says why");
    await refused(call, "member", "POST", "/api/license", { text: "x" });
    await refused(call, "lead", "PUT", "/api/settings", { token: "x-key" });
  });
});

test("a Team lead saves rules and runs Sync on the team's repository", async () => {
  await withServer(["rbac"], async (call) => {
    const saved = await call("lead", "PATCH", `/api/repos/${TEAM}`, {
      remakeCron: CRON,
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(readConfig().repos?.[TEAM]?.remakeCron, CRON);
    const sync = await call("lead", "POST", `/api/repos/${TEAM}/remake`, {});
    assert.equal(sync.status, 200, sync.text);
  });
});

test("a Team lead cannot Sync a deactivated repository", async (t) => {
  // A public repository: seen without a linked account.
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ full_name: TEAM, private: false, visibility: "public" }),
  );
  await withServer(
    ["rbac"],
    async (call) => {
      const path = `/api/repos/${TEAM}/remake`;
      assert.equal((await call("lead", "POST", path, {})).status, 200);
      deactivateRepo(TEAM);
      const before = written();
      const answer = await call("lead", "POST", path, {});
      assert.equal(answer.status, 404, answer.text);
      assert.deepEqual(written(), before, "the refused Sync wrote something");
    },
    true,
  );
});

test("a Team lead gets 403 on Clear and outside the team", async () => {
  await withServer(["rbac"], async (call) => {
    await refused(call, "lead", "DELETE", `/api/repos/${TEAM}/knowledge`);
    await refused(call, "lead", "PATCH", `/api/repos/${OTHER}`, {
      remakeCron: CRON,
    });
    await refused(call, "lead", "POST", `/api/repos/${OTHER}/remake`, {});
  });
});

test("a repository the user cannot see answers like one that does not exist", async () => {
  await withServer(["rbac"], async (call) => {
    const asked: [string, string, unknown?][] = [
      ["GET", "/repos/REPO"],
      ["GET", "/repos/REPO/settings"],
      ["GET", "/repos/REPO/knowledge"],
      ["GET", "/api/repos/REPO"],
      ["GET", "/api/repos/REPO/knowledge"],
      ["PATCH", "/api/repos/REPO", { remakeCron: CRON }],
      ["POST", "/api/repos/REPO/remake", {}],
      ["POST", "/api/repos/REPO/pulls/7/review", {}],
      ["DELETE", "/api/repos/REPO/knowledge"],
    ];
    for (const who of ["member", "lead"] as const) {
      for (const [method, path, body] of asked) {
        const before = written();
        const [hidden, nowhere] = await Promise.all(
          [HIDDEN, NOWHERE].map(async (repo) => {
            const answer = await call(
              who,
              method,
              path.replace("REPO", repo),
              body,
            );
            const name = repo.split("/")[1]!;
            return {
              status: answer.status,
              text: answer.text.replaceAll(name, "NAME"),
            };
          }),
        );
        const label = `${who} ${method} ${path}`;
        assert.equal(hidden!.status, 404, label);
        assert.deepEqual(hidden, nowhere, label);
        assert.deepEqual(written(), before, `${label} wrote something`);
      }
    }
  });
});

/** Ids and links of the controls that change something. */
const SAVE = 'id="save-changes"';
const REMOVE = 'id="remove"';
const SYNC = 'id="remake"';
const SYNC_KNOWLEDGE = 'id="update"';
const CLEAR = 'id="clear"';
const CLEAR_ALL = 'id="clear-all"';
const ADD = 'href="/repos/new"';

const CONTROLS: [string, string[]][] = [
  [`/repos/${TEAM}/settings`, [SAVE, REMOVE]],
  [`/repos/${TEAM}`, [SYNC]],
  [`/repos/${TEAM}/knowledge`, [SYNC_KNOWLEDGE, CLEAR]],
  ["/settings/danger", [CLEAR_ALL]],
  ["/", [ADD]],
];

test("an Admin has the buttons that change something", async () => {
  await withServer(["rbac"], async (call) => {
    for (const [path, controls] of CONTROLS) {
      const page = await call("admin", "GET", path);
      assert.equal(page.status, 200, path);
      for (const control of controls) {
        assert.ok(page.text.includes(control), `${path} has ${control}`);
      }
    }
  });
});

test("a Member has none of them", async () => {
  await withServer(["rbac"], async (call) => {
    for (const [path, controls] of CONTROLS) {
      const page = await call("member", "GET", path);
      for (const control of controls) {
        assert.ok(!page.text.includes(control), `${path} shows ${control}`);
      }
    }
  });
});

test("a Team lead has the buttons of the team's repository only", async () => {
  await withServer(["rbac"], async (call) => {
    const shown: [string, string, boolean][] = [
      [`/repos/${TEAM}/settings`, SAVE, true],
      [`/repos/${TEAM}`, SYNC, true],
      [`/repos/${TEAM}/knowledge`, SYNC_KNOWLEDGE, true],
      [`/repos/${TEAM}/knowledge`, CLEAR, false],
      [`/repos/${OTHER}/settings`, SAVE, false],
      [`/repos/${OTHER}`, SYNC, false],
      [`/repos/${OTHER}/knowledge`, SYNC_KNOWLEDGE, false],
    ];
    for (const [path, control, expected] of shown) {
      const page = await call("lead", "GET", path);
      assert.equal(
        page.text.includes(control),
        expected,
        `${path} ${control} shown: ${!expected}`,
      );
    }
  });
});

test("a server that never had the rbac module lets every user do what they could before", async () => {
  for (const modules of [undefined, ["sso"]]) {
    await withServer(modules, async (call) => {
      for (const [path, controls] of CONTROLS) {
        const page = await call("member", "GET", path);
        assert.equal(page.status, 200, path);
        for (const control of controls) {
          assert.ok(page.text.includes(control), `${path} has ${control}`);
        }
      }
      assert.equal(
        (await call("member", "GET", `/repos/${HIDDEN}`)).status,
        200,
      );
      assert.equal(
        (await call("member", "GET", `/repos/${NOWHERE}`)).status,
        404,
      );
      const base = `/api/repos/${HIDDEN}`;
      const changes: [string, string, unknown?][] = [
        ["PATCH", base, { remakeCron: CRON }],
        ["POST", `${base}/remake`, {}],
        ["PUT", "/api/settings", { coMaintainerMcpAccess: true }],
        ["DELETE", `/api/repos/${TEAM}/knowledge`],
      ];
      for (const [method, path, body] of changes) {
        const answer = await call("member", method, path, body);
        assert.equal(answer.status, 200, `${method} ${path}: ${answer.text}`);
      }
    });
  }
});
