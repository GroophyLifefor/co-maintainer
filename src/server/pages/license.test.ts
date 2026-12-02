/** The license page and its banner: the right words in each state, a file that
 * gives less held for a second click, and the audit log. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withDashboard } from "../../testing/dashboard_pages.ts";
import { getAppDb } from "../../store/app_db.ts";
import { listAudit } from "../../store/audit.ts";
import { readInstallId } from "../../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../../ee/simulate/license_signer.ts";

const DAY = 86_400_000;

test("with no license the page is the free edition and no banner shows", async () => {
  await withDashboard(async (get) => {
    const page = await get("/settings/license");
    assert.equal(page.status, 200);
    assert.match(page.html, /Free edition/);
    assert.match(page.html, /Every review works as usual/);
    assert.doesNotMatch(page.html, /data-license-banner/);
    const home = await get("/");
    assert.doesNotMatch(home.html, /data-license-banner/);
    assert.match(home.html, /href="\/settings\/license"/);
  });
});

test("a license that ended 10 days ago shows its words on every page", async () => {
  const signer = makeTestSigner();
  await withDashboard(
    async (get, send) => {
      const now = Date.now();
      const file = signer.sign({
        install_id: readInstallId(getAppDb()),
        modules: ["sso"],
        issued_at: iso(now - 400 * DAY),
        not_before: iso(now - 400 * DAY),
        expires_at: iso(now - 10 * DAY),
      });
      const loaded = await send("POST", "/api/license", { text: file });
      assert.equal(loaded.status, 200, JSON.stringify(loaded.json));
      for (const path of ["/", "/settings/license", "/activity"]) {
        const page = await get(path);
        assert.match(page.html, /data-license-banner/, path);
        assert.match(page.html, /ended 10 days ago/, path);
        assert.match(page.html, /ask for more time|more time/, path);
      }
    },
    {},
    { licenseKeys: signer.keys },
  );
});

test("a file that gives less asks first, and loading it is written to the audit log", async () => {
  const signer = makeTestSigner();
  await withDashboard(
    async (get, send) => {
      const now = Date.now();
      const id = readInstallId(getAppDb());
      const common = {
        install_id: id,
        issued_at: iso(now - 5 * DAY),
        not_before: iso(now - 5 * DAY),
        expires_at: iso(now + 200 * DAY),
      };
      const big = signer.sign({
        ...common,
        id: "big",
        modules: ["sso", "rbac"],
      });
      const small = signer.sign({
        ...common,
        id: "small",
        modules: ["sso"],
        issued_at: iso(now - 4 * DAY),
      });
      assert.equal(
        (await send("POST", "/api/license", { text: big })).status,
        200,
      );
      const held = await send("POST", "/api/license", { text: small });
      assert.equal(held.status, 409);
      const error = held.json.error as { code: string; detail: string[] };
      assert.equal(error.code, "needs_confirmation");
      assert.deepEqual(error.detail, ["Turns off rbac."]);
      assert.match((await get("/settings/license")).html, /Valid until/);
      const done = await send("POST", "/api/license", {
        text: small,
        confirm: true,
      });
      assert.equal(done.status, 200, JSON.stringify(done.json));
      const rows = listAudit({ kind: "license" }, 10, 0).items;
      assert.equal(rows.length, 2);
      assert.deepEqual(
        rows[0]?.changes.map((c) => c.to),
        ["Turns off rbac."],
      );
    },
    {},
    { licenseKeys: signer.keys },
  );
});

test("a file that does not verify is refused with words and changes nothing", async () => {
  const signer = makeTestSigner();
  await withDashboard(
    async (get, send) => {
      const bad = await send("POST", "/api/license", {
        text: signer.tampered(),
      });
      assert.equal(bad.status, 422);
      assert.match(
        (bad.json.error as { message: string }).message,
        /signature does not match/,
      );
      const empty = await send("POST", "/api/license", { text: "  " });
      assert.equal(empty.status, 422);
      assert.match((await get("/settings/license")).html, /Free edition/);
    },
    {},
    { licenseKeys: signer.keys },
  );
});
