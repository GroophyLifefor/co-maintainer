import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { findInstallationForRepo, listInstallationsWithRepos } from "./app.ts";
import { setTransientDelaysForTest } from "./client.ts";
import { createApp } from "../server/app.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { getRepo } from "../store/repos.ts";
import { writeUserConfig } from "../config.ts";
import { registerHandler } from "../services/jobs.ts";
import { TEST_PKCS1_PEM } from "../testing/fixtures/rsa_key.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

beforeEach(() => setTransientDelaysForTest([0, 0]));
afterEach(() => setTransientDelaysForTest());

const APP_ID = "4900449";
const INSTALLATION_ID = 7;
const PASSWORD = "installation-paging-test";

const name = (n: number) => `acme/repo-${String(n).padStart(3, "0")}`;
const names = (count: number) =>
  Array.from({ length: count }, (_, i) => name(i + 1));

type RepoRequest = { perPage: number; page: number };

/** Answers like GitHub: 30 repositories a page unless `per_page` says more
 * (100 at most), page 1 unless `page` says otherwise. */
async function withGitHub(
  count: number,
  fn: (requests: RepoRequest[]) => Promise<void>,
  failPage?: number,
): Promise<void> {
  const all = names(count);
  const requests: RepoRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/app/installations") {
      const page = Number(url.searchParams.get("page") ?? 1);
      return Response.json(
        page === 1
          ? [
              {
                id: INSTALLATION_ID,
                account: { login: "acme", type: "Organization" },
                suspended_at: null,
              },
            ]
          : [],
      );
    }
    if (url.pathname.endsWith("/access_tokens")) {
      return Response.json({
        token: "ghs_x",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    }
    if (url.pathname === "/installation/repositories") {
      const perPage = Math.min(
        Number(url.searchParams.get("per_page") ?? 30),
        100,
      );
      const page = Number(url.searchParams.get("page") ?? 1);
      requests.push({ perPage, page });
      if (page === failPage) {
        return Response.json({ message: "Server Error" }, { status: 500 });
      }
      return Response.json({
        total_count: all.length,
        repositories: all
          .slice((page - 1) * perPage, page * perPage)
          .map((full_name) => ({ full_name, private: false })),
      });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  try {
    await fn(requests);
  } finally {
    globalThis.fetch = original;
  }
}

async function listed(): Promise<string[]> {
  const result = await listInstallationsWithRepos(APP_ID, TEST_PKCS1_PEM);
  assert.equal(result.length, 1);
  return result[0].repos.map((repo) => repo.fullName);
}

async function withApp(
  fn: (
    request: (path: string, init?: RequestInit) => Promise<Response>,
  ) => Promise<void>,
): Promise<void> {
  const originalConfig = getEnv("CM_CONFIG_PATH");
  const originalDb = getEnv("CM_APP_DB");
  setEnv("CM_CONFIG_PATH", `${tempDirSync()}/config.json`);
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  try {
    await openAppDb();
    await writeUserConfig({
      auth: "gh",
      ai: "none",
      githubAppId: APP_ID,
      githubAppPrivateKey: TEST_PKCS1_PEM,
    });
    // Adding a repository queues init, and this test is not about running it.
    registerHandler("init", { run: () => Promise.resolve() });
    const app = createApp({ password: PASSWORD });
    const login = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-requested-with": "co-maintainer",
        },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.match(/^[^;]*/)![0];
    await fn((path, init = {}) =>
      app.fetch(
        new Request(`http://localhost${path}`, {
          ...init,
          headers: {
            cookie,
            "content-type": "application/json",
            "x-requested-with": "co-maintainer",
          },
        }),
      ),
    );
  } finally {
    await closeAppDb();
    if (originalConfig === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", originalConfig);
    if (originalDb === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", originalDb);
  }
}

test("with 45 repositories, number 31 and number 45 are found", async () => {
  await withGitHub(45, async () => {
    for (const n of [31, 45]) {
      assert.equal(
        await findInstallationForRepo(APP_ID, TEST_PKCS1_PEM, name(n)),
        INSTALLATION_ID,
        `${name(n)} was not found`,
      );
    }
  });
});

test("with 45 repositories, number 45 can be added", async () => {
  await withApp(async (request) => {
    await withGitHub(45, async () => {
      const response = await request("/api/repos", {
        method: "POST",
        body: JSON.stringify({ repo: name(45) }),
      });
      assert.equal(response.status, 200, await response.text());
      assert.equal(Boolean(getRepo(name(45))?.active), true);
    });
  });
});

test("the installations API and the Add repository page get every repository", async () => {
  await withApp(async (request) => {
    await withGitHub(45, async () => {
      const api = await request("/api/installations");
      assert.equal(api.status, 200);
      const { items } = await api.json();
      assert.deepEqual(
        items[0].repos.map((repo: { fullName: string }) => repo.fullName),
        names(45),
      );
      const page = await request("/repos/new");
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.ok(html.includes(name(31)), `${name(31)} is not on the page`);
      assert.ok(html.includes(name(45)), `${name(45)} is not on the page`);
    });
  });
});

test("250 repositories are all listed, in three pages of 100", async () => {
  await withGitHub(250, async (requests) => {
    assert.deepEqual(await listed(), names(250));
    assert.deepEqual(requests, [
      { perPage: 100, page: 1 },
      { perPage: 100, page: 2 },
      { perPage: 100, page: 3 },
    ]);
  });
});

test("an installation with no repositories gives an empty list", async () => {
  await withGitHub(0, async () => {
    assert.deepEqual(await listed(), []);
  });
});

test("a 500 on the second page fails the read like a 500 on the first", async () => {
  const failure = async (failPage: number) => {
    let caught: unknown;
    await withGitHub(
      250,
      async () => {
        await assert.rejects(
          listInstallationsWithRepos(APP_ID, TEST_PKCS1_PEM),
          (error) => {
            caught = error;
            return true;
          },
          `a failed page ${failPage} did not fail the read`,
        );
      },
      failPage,
    );
    const error = caught as Error & { status?: number };
    return {
      name: error.name,
      status: error.status,
      message: error.message,
    };
  };
  const first = await failure(1);
  assert.equal(first.status, 500);
  assert.deepEqual(await failure(2), first);
});
