/** The two bad days of an enterprise installation: going back to a copy of the
 * data volume, and losing the database with no copy. Reviews on their own are
 * tried by the `customer-moves` flow, these are about the license. */
import assert from "node:assert/strict";
import {
  bindLicenseOn,
  readLicenseStateOn,
} from "../license/bind.ts";
import { installId } from "../license/runtime.ts";
import { bothStores } from "./both_stores.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");
const MODULES = ["sso", "rbac", "audit"];

bothStores("a copy of the volume is put back", async (env) => {
  const signer = makeTestSigner();
  const id = await env.step((store) => installId(store));
  const file = signer.sign({
    install_id: id,
    modules: MODULES,
    expires_at: iso(END),
  });
  assert.ok(
    (await env.step((s) => bindLicenseOn(s, file, START, signer.keys))).ok,
  );
  await env.seedReviews(25);
  const rows = await env.reviews();
  const events = await env.step((store) => store.events());
  const restore = await env.backup();

  // Written after the copy was taken, so it does not come back.
  const renewal = signer.sign({
    id: "lic-renewed",
    install_id: id,
    modules: [...MODULES, "scim"],
    expires_at: iso(END + 365 * DAY),
  });
  assert.ok(
    (
      await env.step((s) =>
        bindLicenseOn(s, renewal, START + DAY, signer.keys),
      )
    ).ok,
  );
  await env.seedReviews(3);
  await restore();

  assert.deepEqual(await env.reviews(), rows);
  assert.deepEqual(await env.step((store) => store.events()), events);
  assert.equal(await env.step((store) => installId(store)), id);
  const state = await env.step((s) =>
    readLicenseStateOn(s, START + 2 * DAY, signer.keys),
  );
  assert.deepEqual(state.modules, MODULES);
  assert.deepEqual(state.notes, []);

  // The restored database takes writes: the renewal is loaded again.
  assert.ok(
    (
      await env.step((s) =>
        bindLicenseOn(s, renewal, START + 3 * DAY, signer.keys),
      )
    ).ok,
  );
  assert.equal((await env.step((store) => store.events())).at(0)?.at, START);
});

bothStores("the database is lost with no copy", async (env) => {
  const signer = makeTestSigner();
  const id = await env.step((store) => installId(store));
  const file = signer.sign({
    install_id: id,
    modules: MODULES,
    expires_at: iso(END),
  });
  assert.ok(
    (await env.step((s) => bindLicenseOn(s, file, START, signer.keys))).ok,
  );
  await env.lose();

  // An empty database is a new installation with no license.
  const empty = await env.step((s) =>
    readLicenseStateOn(s, START + DAY, signer.keys),
  );
  assert.equal(empty.status, "none");
  assert.notEqual(await env.step((store) => installId(store)), id);

  // The file the customer kept names the lost installation. Loading it asks
  // first, then it opens the modules again: a note and not a lock.
  const asked = await env.step((s) =>
    bindLicenseOn(s, file, START + 2 * DAY, signer.keys),
  );
  assert.ok(!asked.ok && asked.reason === "needs_confirmation");
  assert.ok(
    (
      await env.step((s) =>
        bindLicenseOn(s, file, START + 2 * DAY, signer.keys, {
          confirmReduction: true,
        }),
      )
    ).ok,
  );
  const back = await env.step((s) =>
    readLicenseStateOn(s, START + 3 * DAY, signer.keys),
  );
  assert.equal(back.status, "active");
  assert.deepEqual(back.modules, MODULES);
  assert.deepEqual(back.notes, ["install_mismatch"]);
});
