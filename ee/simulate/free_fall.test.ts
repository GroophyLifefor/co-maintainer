/** A license that is not renewed falls back to the free product after 30
 * days. The modules close and everything the customer's own data holds stays:
 * the review rows, the license file and the log of changes. Tried on SQLite
 * and on PostgreSQL, with the connection closed and opened again at every
 * step, as restarts do. */
import assert from "node:assert/strict";
import { bindLicenseOn, readLicenseStateOn } from "../license/bind.ts";
import { installId } from "../license/runtime.ts";
import { bothStores } from "./both_stores.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");

bothStores(
  "the free fall closes the modules and keeps the database as it was",
  async (env) => {
    const signer = makeTestSigner();
    await env.seedReviews(25);
    const before = await env.reviews();
    assert.equal(before.length, 25);

    const file = signer.sign({
      install_id: await env.step((s) => installId(s)),
      modules: ["sso", "rbac", "audit"],
      expires_at: iso(END),
    });
    assert.ok(
      (await env.step((s) => bindLicenseOn(s, file, START, signer.keys))).ok,
    );
    const at = (when: number) =>
      env.step((s) => readLicenseStateOn(s, when, signer.keys));
    assert.deepEqual((await at(START + DAY)).modules, ["sso", "rbac", "audit"]);

    // Day 29 after the end: still open. Day 31: free, every module closed.
    assert.equal((await at(END + 29 * DAY)).status, "extension");
    const free = await at(END + 31 * DAY);
    assert.equal(free.status, "free");
    assert.deepEqual(free.modules, []);
    assert.equal(free.dryRun, false);

    // The data is the same rows, after a restart too, and so are the file
    // and the log, so a new license brings the modules back with no loss.
    assert.deepEqual(await env.reviews(), before);
    const kept = await env.step((s) => ({
      text: s.getActive()?.text,
      events: s.events(),
    }));
    assert.equal(kept.text, file.trim());
    assert.ok(kept.events.some((event) => event.detail.endsWith("-> free")));
    const renewal = signer.sign({
      id: "lic-renewed",
      install_id: await env.step((s) => installId(s)),
      modules: ["sso"],
      not_before: iso(END),
      expires_at: iso(END + 365 * DAY),
    });
    // The renewal has one module of the earlier three, so the admin confirms
    // the reduction, as the License page asks.
    const held = await env.step((s) =>
      bindLicenseOn(s, renewal, END + 40 * DAY, signer.keys),
    );
    assert.equal(held.ok, false);
    assert.ok(
      (
        await env.step((s) =>
          bindLicenseOn(s, renewal, END + 40 * DAY, signer.keys, {
            confirmReduction: true,
          }),
        )
      ).ok,
    );
    assert.deepEqual((await at(END + 41 * DAY)).modules, ["sso"]);
    assert.deepEqual(await env.reviews(), before);
  },
);
