import assert from "node:assert/strict";
import { test } from "node:test";
import { reposDir } from "../../config.ts";
import { createApp } from "../../server/app.ts";
import { createRemoteToken } from "../../services/remote_tokens.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { activateRepo, markKnowledgeBuilt } from "../../store/repos.ts";
import { isolateTestFile } from "../../testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../../testing/runtime.ts";

isolateTestFile();

const REPO = "Owner/Repo";
const LIMIT = 16 * 1024;
const MEGABYTE = 1024 * 1024;
const CHUNK = 1024;
const HANDSHAKE = {
  schemaVersion: 1,
  clientVersion: "0.3.0",
  repo: "owner/repo",
};

type App = ReturnType<typeof createApp>;

/** An app with one repository that is ready for review, and one valid token. */
async function withServer(
  fn: (app: App, token: string) => Promise<void>,
): Promise<void> {
  const prevDb = getEnv("CM_APP_DB");
  const prevRepos = getEnv("CM_REPOS_DIR");
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  setEnv("CM_REPOS_DIR", `${tempDirSync()}/repos`);
  try {
    await openAppDb();
    activateRepo(REPO, undefined);
    markKnowledgeBuilt(REPO, "abc");
    const guideDir = `${reposDir()}/${REPO}`;
    await mkdirPath(guideDir, { recursive: true });
    await writeTextFile(`${guideDir}/PR_REVIEW_GUIDE.md`, "# Guide\n");
    const { token } = await createRemoteToken("cli");
    await fn(createApp({ password: "test-password" }), token);
  } finally {
    await closeAppDb();
    if (prevDb === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", prevDb);
    if (prevRepos === undefined) deleteEnv("CM_REPOS_DIR");
    else setEnv("CM_REPOS_DIR", prevRepos);
  }
}

function headers(token?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  };
}

function post(body: string, token?: string): Request {
  return new Request("http://localhost/api/remote/handshake", {
    method: "POST",
    headers: headers(token),
    body,
  });
}

/** A handshake with no Content-Length that hands out its body one chunk per
 * read, so the test sees how much of it the server asked for. */
function streamed(
  text: string,
  token?: string,
): { request: Request; pulled: () => number } {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + CHUNK));
        offset = Math.min(offset + CHUNK, bytes.length);
      },
    },
    { highWaterMark: 0 },
  );
  const init = {
    method: "POST",
    headers: headers(token),
    body,
    duplex: "half",
  };
  return {
    request: new Request("http://localhost/api/remote/handshake", init),
    pulled: () => offset,
  };
}

/** A valid handshake padded to exactly `size` bytes. */
function handshakeOfSize(size: number): string {
  const empty = JSON.stringify({ ...HANDSHAKE, padding: "" });
  return JSON.stringify({
    ...HANDSHAKE,
    padding: "x".repeat(size - empty.length),
  });
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as {
    error?: { code?: string; message?: string };
  };
  assert.equal(typeof body.error?.message, "string");
  return body.error?.code ?? "";
}

test("a handshake without a token is refused and its body is not read", async () => {
  await withServer(async (app) => {
    const { request, pulled } = streamed(handshakeOfSize(MEGABYTE));
    const response = await app.fetch(request, "192.0.2.1");
    assert.equal(response.status, 401);
    assert.equal(await errorCode(response), "token_invalid");
    assert.equal(pulled(), 0, "bytes read from the body");
    assert.equal(request.bodyUsed, false);
  });
});

test("a handshake with a wrong token is refused and its body is not read", async () => {
  await withServer(async (app) => {
    const { request, pulled } = streamed(handshakeOfSize(MEGABYTE), "wrong");
    const response = await app.fetch(request, "192.0.2.2");
    assert.equal(response.status, 401);
    assert.equal(await errorCode(response), "token_invalid");
    assert.equal(pulled(), 0, "bytes read from the body");
    assert.equal(request.bodyUsed, false);
  });
});

test("a body that is not JSON does not change the answer without a token", async () => {
  await withServer(async (app) => {
    const response = await app.fetch(post("not json"), "192.0.2.3");
    assert.equal(response.status, 401);
    assert.equal(await errorCode(response), "token_invalid");
  });
});

test("a 20 KB handshake with a valid token is too large", async () => {
  await withServer(async (app, token) => {
    const response = await app.fetch(
      post(handshakeOfSize(20 * 1024), token),
      "192.0.2.4",
    );
    assert.equal(response.status, 413);
    assert.equal(await errorCode(response), "payload_too_large");
  });
});

test("the handshake limit is 16 KB", async () => {
  await withServer(async (app, token) => {
    const at = await app.fetch(
      post(handshakeOfSize(LIMIT), token),
      "192.0.2.5",
    );
    assert.equal(at.status, 200);
    const over = await app.fetch(
      post(handshakeOfSize(LIMIT + 1), token),
      "192.0.2.5",
    );
    assert.equal(over.status, 413);
    assert.equal(await errorCode(over), "payload_too_large");
  });
});

test("reading stops at the limit when the body declares no length", async () => {
  await withServer(async (app, token) => {
    const { request, pulled } = streamed(handshakeOfSize(MEGABYTE), token);
    const response = await app.fetch(request, "192.0.2.6");
    assert.equal(response.status, 413);
    assert.equal(await errorCode(response), "payload_too_large");
    assert.ok(pulled() <= LIMIT + CHUNK, `read ${pulled()} bytes`);
  });
});

test("a normal handshake with a valid token is answered", async () => {
  await withServer(async (app, token) => {
    const response = await app.fetch(
      post(JSON.stringify(HANDSHAKE), token),
      "192.0.2.7",
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      token?: { name?: string };
      repo?: { fullName?: string };
      limits?: { maxBodyBytes?: number };
    };
    assert.equal(body.token?.name, "cli");
    assert.equal(body.repo?.fullName, REPO);
    // The advertised limit is the one of the other endpoints.
    assert.equal(body.limits?.maxBodyBytes, 52_428_800);
  });
});

test("other remote endpoints still accept more than 16 KB", async () => {
  await withServer(async (app, token) => {
    const response = await app.fetch(
      new Request("http://localhost/api/remote/reviews", {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({ padding: "x".repeat(20 * 1024) }),
      }),
      "192.0.2.8",
    );
    assert.equal(response.status, 400);
    assert.equal(await errorCode(response), "bad_request");
  });
});

test("five wrong tokens lock the address out", async () => {
  await withServer(async (app, token) => {
    const ip = "192.0.2.9";
    for (let attempt = 1; attempt <= 5; attempt++) {
      const { request, pulled } = streamed(JSON.stringify(HANDSHAKE), "wrong");
      const response = await app.fetch(request, ip);
      assert.equal(response.status, 401, `attempt ${attempt}`);
      assert.equal(pulled(), 0, "bytes read from the body");
    }
    const locked = await app.fetch(post(JSON.stringify(HANDSHAKE), token), ip);
    assert.equal(locked.status, 429);
    assert.equal(await errorCode(locked), "locked_out");
  });
});
