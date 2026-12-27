/** Clearing knowledge from the dashboard leaves exactly one audit row that
 * says who cleared what, and a clear that did not happen leaves none. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, type App } from "../app.ts";
import { createSession } from "../auth.ts";
import { cacheDbPath, reposDir, writeUserConfig } from "../../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../../store/app_db.ts";
import { listAudit, type AuditRow } from "../../store/audit.ts";
import { insertJob, setJobStatus } from "../../store/jobs.ts";
import { activateRepo, markKnowledgeBuilt } from "../../store/repos.ts";
import { withIsolatedHome } from "../../testing/isolated_home.ts";
import { isolateTestFile } from "../../testing/locations.ts";
import { mkdirPath, writeTextFile } from "../../testing/runtime.ts";
import { readInstallId } from "../../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../../ee/simulate/license_signer.ts";

isolateTestFile();

const PASSWORD = "knowledge-audit-test";
const DAY = 86_400_000;

type Answer = { status: number; text: string };
type Call = (
  token: string,
  method: string,
  path: string,
  body?: unknown,
) => Promise<Answer>;

async function send(
  app: App,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-requested-with": "co-maintainer",
        ...(token
          ? { authorization: `Bearer ${token}`, cookie: `cm=${token}` }
          : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, text: await response.text() };
}

/** A signed in dashboard, with a license holding `modules` when given. */
async function withServer(
  modules: string[],
  fn: (call: Call, admin: string) => Promise<void>,
): Promise<void> {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      await writeUserConfig({ auth: "gh", ai: "none" });
      const signer = makeTestSigner();
      const app = createApp({
        password: PASSWORD,
        licenseKeys: signer.keys,
      });
      const login = await send(app, undefined, "POST", "/api/login", {
        password: PASSWORD,
      });
      const admin = (JSON.parse(login.text) as { token: string }).token;
      if (modules.length > 0) {
        const now = Date.now();
        const file = signer.sign({
          install_id: readInstallId(getAppDb()),
          modules,
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        });
        const loaded = await send(app, admin, "POST", "/api/license", {
          text: file,
        });
        assert.equal(loaded.status, 200, loaded.text);
      }
      await fn(
        (token, method, path, body) => send(app, token, method, path, body),
        admin,
      );
    } finally {
      await closeAppDb();
    }
  });
}

async function seedRepo(repo: string): Promise<void> {
  activateRepo(repo, 9);
  markKnowledgeBuilt(repo, "abc");
  await mkdirPath(`${reposDir()}/${repo}`, { recursive: true });
  await writeTextFile(`${reposDir()}/${repo}/SKILL.md`, "# guide\n");
}

function allRows(): AuditRow[] {
  return listAudit({}, 200, 0).items;
}

/** The rows written while `act` ran. */
async function written(act: () => Promise<void>): Promise<AuditRow[]> {
  const before = new Set(allRows().map((row) => row.id));
  await act();
  return allRows().filter((row) => !before.has(row.id));
}

function shape(rows: AuditRow[]) {
  return rows.map(({ kind, summary, target, actor }) => ({
    kind,
    summary,
    target,
    actor,
  }));
}

const ONE = "Cleared the repository knowledge";

for (const [query, suffix] of [
  ["", ""],
  ["?includeCache=1", ", cache included"],
] as const) {
  test(`clearing one repository${query} writes one row`, async () => {
    await withServer([], async (call) => {
      await seedRepo("acme/web");
      await seedRepo("acme/api");
      const { token } = await createSession("mia");
      const rows = await written(async () => {
        const answer = await call(
          token,
          "DELETE",
          `/api/repos/acme/web/knowledge${query}`,
        );
        assert.equal(answer.status, 200, answer.text);
      });
      assert.deepEqual(shape(rows), [
        {
          kind: "repo",
          summary: `${ONE}${suffix}`,
          target: "acme/web",
          actor: "mia",
        },
      ]);
    });
  });

  test(`clearing all 3 repositories${query} writes one row`, async () => {
    await withServer([], async (call) => {
      for (const repo of ["acme/web", "acme/api", "acme/docs"]) {
        await seedRepo(repo);
      }
      const { token } = await createSession("mia");
      const rows = await written(async () => {
        const answer = await call(token, "DELETE", `/api/knowledge${query}`);
        assert.equal(answer.status, 200, answer.text);
      });
      assert.deepEqual(shape(rows), [
        {
          kind: "repo",
          summary: `Cleared the knowledge of 3 repositories${suffix}`,
          target: null,
          actor: "mia",
        },
      ]);
    });
  });
}

test("clearing all with no repositories writes a row saying 0", async () => {
  await withServer([], async (call, admin) => {
    const rows = await written(async () => {
      const answer = await call(admin, "DELETE", "/api/knowledge");
      assert.equal(answer.status, 200, answer.text);
    });
    assert.deepEqual(shape(rows), [
      {
        kind: "repo",
        summary: "Cleared the knowledge of 0 repositories",
        target: null,
        actor: "admin",
      },
    ]);
  });
});

test("a clear refused for a job writes nothing, the allowed one writes once", async () => {
  await withServer([], async (call, admin) => {
    for (const [repo, type, running, code] of [
      ["acme/web", "init", false, "jobs_running"],
      ["acme/api", "remake", true, "job_not_abortable"],
    ] as const) {
      await seedRepo(repo);
      insertJob({ id: repo, type, repo });
      if (running) setJobStatus(repo, "running");
      const query = running ? "?onRunning=abort" : "";
      for (const path of [`/api/repos/${repo}/knowledge`, "/api/knowledge"]) {
        const refused = await written(async () => {
          const answer = await call(admin, "DELETE", `${path}${query}`);
          assert.equal(answer.status, 409, answer.text);
          assert.equal(JSON.parse(answer.text).error.code, code);
        });
        assert.deepEqual(refused, [], `${path} wrote while refusing`);
      }
      // Out of the way of the next round's clear all.
      setJobStatus(repo, "canceled");
    }
    const rows = await written(async () => {
      insertJob({ id: "queued", type: "init", repo: "acme/web" });
      const answer = await call(
        admin,
        "DELETE",
        "/api/repos/acme/web/knowledge?onRunning=abort",
      );
      assert.equal(answer.status, 200, answer.text);
    });
    assert.deepEqual(
      rows.map((row) => row.summary),
      [ONE],
    );
  });
});

test("a clear that throws writes nothing", async () => {
  await withServer([], async (call, admin) => {
    await seedRepo("acme/web");
    // A cache.db that is not a database makes the delete fail half way.
    const path = cacheDbPath();
    await mkdirPath(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await writeTextFile(path, "this is not a sqlite database\n".repeat(200));
    for (const route of ["/api/repos/acme/web/knowledge", "/api/knowledge"]) {
      // The failed attempt before this one already took the guides.
      await seedRepo("acme/web");
      const rows = await written(async () => {
        let status: number;
        try {
          status = (await call(admin, "DELETE", route)).status;
        } catch {
          status = 500;
        }
        assert.notEqual(status, 200, `${route} did not fail`);
      });
      assert.deepEqual(rows, [], `${route} wrote a row for a failed clear`);
    }
    // The same setup with a usable cache does write.
    await writeTextFile(path, "");
    const rows = await written(async () => {
      const answer = await call(
        admin,
        "DELETE",
        "/api/repos/acme/web/knowledge",
      );
      assert.equal(answer.status, 200, answer.text);
    });
    assert.equal(rows.length, 1);
  });
});

test("a Member's refused clear writes nothing", async () => {
  await withServer(["rbac"], async (call, admin) => {
    await seedRepo("acme/web");
    getAppDb()
      .prepare(
        `INSERT INTO users (github_login, is_admin, created_at) VALUES ('mia', 0, ?)`,
      )
      .run(new Date().toISOString());
    const member = (await createSession("mia")).token;
    for (const path of ["/api/repos/acme/web/knowledge", "/api/knowledge"]) {
      const rows = await written(async () => {
        const answer = await call(member, "DELETE", path);
        assert.ok(
          answer.status === 403 || answer.status === 404,
          `${path}: ${answer.status} ${answer.text}`,
        );
      });
      assert.deepEqual(rows, [], `${path} wrote a row`);
    }
    const rows = await written(async () => {
      const answer = await call(admin, "DELETE", "/api/knowledge");
      assert.equal(answer.status, 200, answer.text);
    });
    assert.equal(rows.length, 1);
  });
});

test("the Audit log page lists the clears", async () => {
  await withServer(["audit"], async (call, admin) => {
    await seedRepo("acme/web");
    await seedRepo("acme/api");
    for (const path of ["/api/repos/acme/web/knowledge", "/api/knowledge"]) {
      const answer = await call(admin, "DELETE", path);
      assert.equal(answer.status, 200, answer.text);
    }
    const page = await call(admin, "GET", "/settings/audit?kind=repo");
    assert.equal(page.status, 200);
    const table = page.text.slice(page.text.indexOf("<tbody>"));
    assert.ok(table.includes(ONE), "the single clear is not listed");
    assert.ok(table.includes("acme/web"), "the target is not listed");
    assert.match(table, /Cleared the knowledge of \d repositories/);
  });
});
