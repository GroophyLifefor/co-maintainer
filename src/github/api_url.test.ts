/** `CM_GITHUB_API_URL` is the one address every GitHub REST call goes to.
 *
 * The address may be read when a module loads, so each case runs in a process
 * of its own, with the variable and the license in place before the first
 * import of the product. `fetch` is replaced there: nothing leaves the machine,
 * and every requested URL is reported back. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { isolateTestFile } from "../testing/locations.ts";
import { commandOutput, makeTempDir, remove } from "../util/runtime.ts";
import { runtimeExecPath } from "../testing/runtime.ts";

isolateTestFile();

const ROOT = join(import.meta.dirname, "..", "..");

const CHILD = `
const { makeTestSigner } = await import("./ee/simulate/license_signer.ts");
const { LICENSE_KEYS } = await import("./ee/license/keys.ts");
const { bindLicense, readInstallId } = await import("./ee/license/bind.ts");
const { openAppDb, getAppDb, closeAppDb } = await import("./src/store/app_db.ts");

await openAppDb();
if (process.env.TEST_LICENSE === "1") {
  const signer = makeTestSigner();
  Object.assign(LICENSE_KEYS, signer.keys);
  const bound = bindLicense(getAppDb(), signer.sign({
    install_id: readInstallId(getAppDb()),
    issued_at: "2020-01-01T00:00:00Z",
    not_before: "2020-01-01T00:00:00Z",
    expires_at: "2099-01-01T00:00:00Z",
  }), Date.now());
  if (!bound.ok || bound.state.status !== "active") {
    throw new Error("the test license did not load: " + JSON.stringify(bound));
  }
}

const seen = [];
const json = (body) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { "content-type": "application/json" },
});
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push(url);
  const path = new URL(url).pathname;
  if (url === "https://github.com/login/oauth/access_token") {
    return json({ access_token: "oauth-token" });
  }
  if (path.endsWith("/access_tokens")) {
    return json({ token: "ghs_x", expires_at: new Date(Date.now() + 3600000).toISOString() });
  }
  if (path.endsWith("/conversions")) return json({ id: 1, pem: "pem" });
  if (path.endsWith("/app/installations")) return json([]);
  if (path.endsWith("/user/repos") || path.endsWith("/pulls")) return json([]);
  return json({ login: "octo", slug: "app" });
};

const { AppClient, AppJwtClient } = await import("./src/github/app.ts");
const { githubLoginFromCode } = await import("./src/github/oauth.ts");
const { PatClient } = await import("./src/github/pat.ts");
const { testGithubAccess, testAppAccess } = await import("./src/services/credentials.ts");
const { convertManifest } = await import("./src/github/app_manifest.ts");
const { TEST_PKCS1_PEM } = await import("./src/testing/fixtures/rsa_key.ts");

const calls = {};
const record = async (name, work) => {
  const from = seen.length;
  await work();
  calls[name] = seen.slice(from);
};

const app = new AppClient("1", TEST_PKCS1_PEM, 7);
await record("app token and read", () => app.request("repos/o/r"));
await record("app write", () => app.write("repos/o/r/issues", {}));
await record("app patch", () => app.patch("repos/o/r/issues/1", {}));
await record("app installations", () => new AppJwtClient("1", TEST_PKCS1_PEM).listInstallations());
await record("oauth user lookup", () => githubLoginFromCode({
  clientId: "id", clientSecret: "secret", code: "code", redirectUri: "http://localhost/cb",
}));
const pat = new PatClient("token");
await record("pat read", () => pat.request("repos/o/r"));
await record("pat write", () => pat.write("repos/o/r/issues", {}));
await record("pat check run update", () => pat.updateCheckRun("repos/o/r/check-runs/1", {}));
await record("pat pages", () => pat.pages("repos/o/r/pulls"));
await record("token credential check", () => testGithubAccess({ auth: "pat", githubPat: "token" }));
await record("app credential check", () => testAppAccess({ appId: "1", privateKeyPem: TEST_PKCS1_PEM }));
await record("manifest conversion", () => convertManifest("abc"));
await closeAppDb();
console.log("CALLS " + JSON.stringify(calls));
`;

async function requestedUrls(
  apiUrl: string | undefined,
  licensed: boolean,
): Promise<Record<string, string[]>> {
  const dir = await makeTempDir({ prefix: "cm-api-url-" });
  try {
    const result = await commandOutput(runtimeExecPath(), {
      args: ["--input-type=module", "-e", CHILD],
      cwd: ROOT,
      env: {
        ...process.env,
        CM_CONFIG_PATH: join(dir, "config.json"),
        CM_APP_DB: join(dir, "app.db"),
        CM_GITHUB_API_URL: apiUrl,
        TEST_LICENSE: licensed ? "1" : "0",
      },
      stdout: "piped",
      stderr: "piped",
    });
    const out = new TextDecoder().decode(result.stdout);
    const line = out.split("\n").find((text) => text.startsWith("CALLS "));
    assert.ok(
      result.success && line,
      `the calls did not run:\n${out}\n${new TextDecoder().decode(result.stderr)}`,
    );
    return JSON.parse(line.slice("CALLS ".length)) as Record<string, string[]>;
  } finally {
    await remove(dir, { recursive: true }).catch(() => {});
  }
}

/** The OAuth code exchange is the web login, not the API. */
const WEB_LOGIN = "https://github.com/login/oauth/access_token";

function assertAllGoTo(calls: Record<string, string[]>, base: string): void {
  const wrong: string[] = [];
  for (const [name, urls] of Object.entries(calls)) {
    const api = urls.filter((url) => url !== WEB_LOGIN);
    if (api.length === 0) wrong.push(`${name}: no API request`);
    for (const url of api) {
      const rest = url.startsWith(`${base}/`)
        ? url.slice(base.length + 1)
        : undefined;
      if (rest === undefined || rest.startsWith("/")) {
        wrong.push(`${name}: ${url}`);
      }
    }
  }
  assert.deepEqual(wrong, [], `every call must go to ${base}/`);
}

test("with an Enterprise license every GitHub call goes to CM_GITHUB_API_URL, trailing slash removed", async () => {
  const calls = await requestedUrls("https://ghe.example.test/api/v3/", true);
  assertAllGoTo(calls, "https://ghe.example.test/api/v3");
});

test("without the setting every GitHub call goes to https://api.github.com", async () => {
  const calls = await requestedUrls(undefined, false);
  assertAllGoTo(calls, "https://api.github.com");
});
