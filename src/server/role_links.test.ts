/** With the `rbac` module no button or Ctrl K palette entry leads a user to a
 * page their role refuses. Plain links inside a sentence are not checked. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";
import { writeUserConfig } from "../config.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { activateRepo } from "../store/repos.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { readInstallId } from "../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";

isolateTestFile();

const REPO = "acme/widgets";
const PASSWORD = "role-links-test";
const DAY = 86_400_000;

const PAGES = [
  "/",
  "/activity",
  "/findings",
  "/usage",
  `/repos/${REPO}`,
  `/repos/${REPO}/pulls`,
  `/repos/${REPO}/pushes`,
  `/repos/${REPO}/remote`,
  `/repos/${REPO}/knowledge`,
  `/repos/${REPO}/settings`,
];

test("no button or palette entry leads a Member to a refusal", async () => {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      // No GitHub App: the pages offer to connect one.
      await writeUserConfig({
        auth: "gh",
        ai: "openrouter",
        token: "server-key",
        highModel: "config/high",
        lowModel: "config/low",
      });
      activateRepo(REPO, 9);
      const signer = makeTestSigner();
      const app = createApp({
        password: PASSWORD,
        licenseKeys: signer.keys,
        sees: () => true,
      });
      const send = async (
        token: string | undefined,
        path: string,
        body?: unknown,
      ) => {
        const response = await app.fetch(
          new Request(`http://localhost${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
              "content-type": "application/json",
              "x-requested-with": "co-maintainer",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
        return { status: response.status, text: await response.text() };
      };
      const login = await send(undefined, "/api/login", {
        password: PASSWORD,
      });
      const admin = JSON.parse(login.text).token as string;
      const now = Date.now();
      const loaded = await send(admin, "/api/license", {
        text: signer.sign({
          install_id: readInstallId(getAppDb()),
          modules: ["rbac"],
          issued_at: iso(now - DAY),
          not_before: iso(now - DAY),
          expires_at: iso(now + 200 * DAY),
        }),
      });
      assert.equal(loaded.status, 200, loaded.text);
      getAppDb()
        .prepare(
          `INSERT INTO users (github_login, is_admin, created_at) VALUES ('mia', 0, ?)`,
        )
        .run(new Date().toISOString());
      const member = (await createSession("mia")).token;

      const search = await send(member, "/api/search?q=");
      const links: { from: string; href: string }[] = JSON.parse(search.text)
        .groups.flatMap((group: { items: { href: string }[] }) => group.items)
        .map((item: { href: string }) => ({
          from: "palette",
          href: item.href,
        }));
      for (const path of PAGES) {
        const page = await send(member, path);
        assert.equal(page.status, 200, path);
        for (const [tag, href] of page.text.matchAll(
          /<a\b[^>]*?href="(\/[^"#?]*)[^"]*"[^>]*>/g,
        )) {
          if (/class="(btn|item)/.test(tag)) {
            links.push({ from: path, href: href! });
          }
        }
      }

      const refused = [];
      for (const link of links) {
        if ((await send(member, link.href)).status === 403) refused.push(link);
      }
      assert.deepEqual(refused, []);
    } finally {
      await closeAppDb();
    }
  });
});
