/** The remote review server's refusals: who is locked out, whose job a token
 * may read or cancel, which pushes are refused. Each test drives the real
 * routes and also shows the request that is let through, so a refusal cannot
 * pass for an unrelated reason. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reposDir } from "../../config.ts";
import { createApp } from "../../server/app.ts";
import { createRemoteToken } from "../../services/remote_tokens.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { getJob } from "../../store/jobs.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  setDefaultBranch,
} from "../../store/repos.ts";
import { withIsolatedHome } from "../../testing/isolated_home.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  readTextFile,
  setEnv,
  writeTextFile,
} from "../../testing/runtime.ts";

const REPO = "Owner/Repo";

type App = ReturnType<typeof createApp>;

/** A server with one initialised repository and the given own-key policy. */
async function withServer(
  fn: (app: App) => Promise<void>,
  policy: "off" | "allow" | "require" = "off",
): Promise<void> {
  const previous = getEnv("CM_REMOTE_BYOK_POLICY");
  setEnv("CM_REMOTE_BYOK_POLICY", policy);
  try {
    await withIsolatedHome(async () => {
      try {
        await openAppDb();
        activateRepo(REPO, undefined);
        markKnowledgeBuilt(REPO, "abc");
        setDefaultBranch(REPO, "main");
        const guideDir = `${reposDir()}/${REPO}`;
        await mkdirPath(guideDir, { recursive: true });
        await writeTextFile(`${guideDir}/PR_REVIEW_GUIDE.md`, "# Guide\n");
        await fn(createApp({ password: "test-password" }));
      } finally {
        await closeAppDb();
      }
    });
  } finally {
    if (previous === undefined) deleteEnv("CM_REMOTE_BYOK_POLICY");
    else setEnv("CM_REMOTE_BYOK_POLICY", previous);
  }
}

function send(
  app: App,
  method: string,
  path: string,
  token: string | undefined,
  body?: unknown,
  address?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    address,
  );
}

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code;
}

async function submitBody(): Promise<Record<string, unknown>> {
  return JSON.parse(
    await readTextFile(
      new URL("../fixtures/v1/submit.request.json", import.meta.url),
    ),
  );
}

async function pushBody(ref: string): Promise<Record<string, unknown>> {
  return {
    ...(await submitBody()),
    push: { before: "a".repeat(40), after: "b".repeat(40), ref },
  };
}

const GUIDES = `/api/remote/guides?repo=${encodeURIComponent(REPO)}`;

// The failure counts live in the process, so each case uses its own address.
for (const [name, badToken, address] of [
  ["a wrong token", "cmr_wrong", "192.0.2.1"],
  ["no token", undefined, "192.0.2.2"],
] as const) {
  test(`five requests with ${name} lock the address out`, async () => {
    await withServer(async (app) => {
      const { token } = await createRemoteToken("cli");
      const get = (bearer: string | undefined, from: string = address) =>
        send(app, "GET", GUIDES, bearer, undefined, from);
      const fail = async (times: number) => {
        for (let i = 0; i < times; i++) {
          assert.equal((await get(badToken)).status, 401);
        }
      };

      await fail(4);
      assert.equal((await get(token)).status, 200, "four failures are allowed");
      await fail(1);

      const locked = await get(token);
      assert.equal(locked.status, 429, "a good token is refused while locked");
      assert.equal(await errorCode(locked), "locked_out");
      assert.equal((await get(token, "192.0.2.200")).status, 200);
    });
  });
}

/** A queued review of the first token, and a second valid token. */
async function reviewAndTwoTokens(app: App) {
  const owner = await createRemoteToken("owner");
  const other = await createRemoteToken("other");
  const response = await send(
    app,
    "POST",
    "/api/remote/reviews",
    owner.token,
    await submitBody(),
  );
  assert.equal(response.status, 202);
  const { jobId } = (await response.json()) as { jobId: string };
  return { owner: owner.token, other: other.token, jobId };
}

test("only the token that submitted a review can sync it", async () => {
  await withServer(async (app) => {
    const { owner, other, jobId } = await reviewAndTwoTokens(app);
    const sync = (token: string) =>
      send(app, "POST", `/api/remote/reviews/${jobId}/sync`, token, {
        schemaVersion: 1,
        afterLogSeq: 0,
      });

    const refused = await sync(other);
    assert.equal(refused.status, 404);
    assert.equal(await errorCode(refused), "not_found");
    assert.equal((await sync(owner)).status, 200);
  });
});

test("only the token that submitted a review can cancel it", async () => {
  await withServer(async (app) => {
    const { owner, other, jobId } = await reviewAndTwoTokens(app);
    const cancel = (token: string) =>
      send(app, "DELETE", `/api/remote/reviews/${jobId}`, token);

    const refused = await cancel(other);
    assert.equal(refused.status, 404);
    assert.equal(await errorCode(refused), "not_found");
    assert.equal(getJob(jobId)?.status, "queued", "the job is left alone");

    assert.equal((await cancel(owner)).status, 204);
    assert.equal(getJob(jobId)?.status, "canceled");
  });
});

for (const [policy, key, code] of [
  ["off", "sk-own-key", "byok_not_allowed"],
  ["require", undefined, "byok_required"],
] as const) {
  test(`a push review is refused with ${code} under the ${policy} policy`, async () => {
    await withServer(async (app) => {
      const { token } = await createRemoteToken("cli");
      const push = async (ownKey: string | undefined) =>
        send(app, "POST", "/api/remote/reviews", token, {
          ...(await pushBody("refs/heads/main")),
          ...(ownKey === undefined ? {} : { byok: { key: ownKey } }),
        });

      const refused = await push(key);
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), code);
      // The same push that follows the policy is accepted.
      const allowed = await push(key === undefined ? "sk-own-key" : undefined);
      assert.equal(allowed.status, 202);
    }, policy);
  });
}

test("a push review is accepted for the default branch only", async () => {
  await withServer(async (app) => {
    const { token } = await createRemoteToken("cli");
    const push = async (ref: string) =>
      send(app, "POST", "/api/remote/reviews", token, await pushBody(ref));

    for (const ref of [
      "refs/heads/feature/login",
      "refs/heads/main-2",
      "refs/heads/release/main",
    ]) {
      const refused = await push(ref);
      assert.equal(refused.status, 409, ref);
      assert.equal(await errorCode(refused), "not_default_branch", ref);
    }
    assert.equal((await push("refs/heads/main")).status, 202);
  });
});
