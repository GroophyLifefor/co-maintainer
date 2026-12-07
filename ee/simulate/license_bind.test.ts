/** The binding as `set --license` and `serve` use it: a valid file is active,
 * the daily check moves the state on day 3, 7 and 30 after the end, and a
 * clock set back does not wind the time back. Every scenario runs on SQLite
 * and on PostgreSQL, with a new connection at every step. The scenario of the
 * check timer stays on SQLite, it takes a database handle. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  bindLicenseOn,
  readLicenseStateOn,
  startLicenseCheck,
} from "../license/bind.ts";
import { installId } from "../license/runtime.ts";
import { bothStores } from "./both_stores.ts";
import { iso, makeTestSigner } from "./license_signer.ts";

const DAY = 86_400_000;
const START = Date.parse("2027-03-01T00:00:00Z");
const END = Date.parse("2028-03-01T00:00:00Z");

bothStores(
  "a valid file is active and the state follows the days after its end",
  async (env) => {
    const signer = makeTestSigner();
    const file = signer.sign({
      install_id: await env.step((s) => installId(s)),
      modules: ["sso", "rbac"],
      expires_at: iso(END),
    });
    const bound = await env.step((s) =>
      bindLicenseOn(s, file, START, signer.keys),
    );
    assert.ok(bound.ok);
    assert.equal(bound.state.status, "active");
    assert.deepEqual(bound.state.modules, ["sso", "rbac"]);
    const at = (when: number) =>
      env.step((s) => readLicenseStateOn(s, when, signer.keys));
    assert.equal((await at(END + 2 * DAY)).status, "expired-grace");
    assert.equal((await at(END + 3 * DAY)).status, "expired-warn");
    assert.equal((await at(END + 7 * DAY)).status, "extension");
    assert.equal((await at(END + 29 * DAY)).status, "extension");
    assert.equal((await at(END + 30 * DAY)).status, "free");
  },
);

bothStores("a clock set back does not give the time back", async (env) => {
  const signer = makeTestSigner();
  const file = signer.sign({
    install_id: await env.step((s) => installId(s)),
    expires_at: iso(END),
  });
  assert.ok(
    (await env.step((s) => bindLicenseOn(s, file, START, signer.keys))).ok,
  );
  const at = (when: number) =>
    env.step((s) => readLicenseStateOn(s, when, signer.keys));
  assert.equal((await at(END + 31 * DAY)).status, "free");
  const back = await at(START + DAY);
  assert.equal(back.status, "free");
  assert.ok(back.notes.includes("clock_went_back"));
});

bothStores(
  "a refused file leaves the one in use, and a new valid file replaces it",
  async (env) => {
    const signer = makeTestSigner();
    const id = await env.step((s) => installId(s));
    const first = signer.sign({
      id: "lic-a",
      install_id: id,
      expires_at: iso(END),
    });
    assert.ok(
      (await env.step((s) => bindLicenseOn(s, first, START, signer.keys))).ok,
    );
    const refused = await env.step((s) =>
      bindLicenseOn(s, signer.tampered({ id: "lic-x" }), START, signer.keys),
    );
    assert.equal(refused.ok, false);
    assert.equal(
      (await env.step((s) => readLicenseStateOn(s, START + DAY, signer.keys)))
        .status,
      "active",
    );
    const second = signer.sign({
      id: "lic-b",
      install_id: id,
      expires_at: iso(END),
    });
    const replaced = await env.step((s) =>
      bindLicenseOn(s, second, START + DAY, signer.keys),
    );
    assert.ok(replaced.ok && replaced.replaced);
    const kept = await env.step((s) => ({
      active: s.getActive()?.licenseId,
      history: s.history().length,
    }));
    assert.equal(kept.active, "lic-b");
    assert.equal(kept.history, 1);
  },
);

test("the check runs at once and never throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-license-bind-"));
  try {
    const db = new DatabaseSync(join(dir, "app.db"));
    try {
      const seen: string[] = [];
      const check = startLicenseCheck({
        db: () => db,
        now: () => START,
        onState: (state) => seen.push(state.status),
      });
      check.stop();
      assert.deepEqual(seen, ["none"]);
      const broken = startLicenseCheck({
        db: () => {
          throw new Error("db gone");
        },
      });
      broken.stop();
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

bothStores(
  "a file that gives less is held until it is confirmed, and the confirmation is logged",
  async (env) => {
    const signer = makeTestSigner();
    const id = await env.step((s) => installId(s));
    const big = signer.sign({
      id: "lic-big",
      install_id: id,
      modules: ["sso", "rbac"],
      seats: 50,
      issued_at: iso(START),
      expires_at: iso(END),
    });
    const small = signer.sign({
      id: "lic-small",
      install_id: id,
      modules: ["sso"],
      seats: 50,
      issued_at: iso(START + DAY),
      expires_at: iso(END),
    });
    assert.ok(
      (await env.step((s) => bindLicenseOn(s, big, START, signer.keys))).ok,
    );
    const held = await env.step((s) =>
      bindLicenseOn(s, small, START + DAY, signer.keys),
    );
    assert.equal(held.ok, false);
    assert.equal(!held.ok && held.reason, "needs_confirmation");
    assert.deepEqual(!held.ok && "reductions" in held ? held.reductions : [], [
      { kind: "modules", removed: ["rbac"] },
    ]);
    // Nothing changed: the first file is still the one in use.
    const still = await env.step((s) =>
      readLicenseStateOn(s, START + DAY, signer.keys),
    );
    assert.deepEqual(still.modules, ["sso", "rbac"]);
    const done = await env.step((s) =>
      bindLicenseOn(s, small, START + DAY, signer.keys, {
        confirmReduction: true,
      }),
    );
    assert.ok(done.ok);
    assert.deepEqual(done.state.modules, ["sso"]);
    const events = await env.step((s) => s.events());
    assert.ok(events.some((e) => e.kind === "reduction_confirmed"));
    assert.ok(
      events.some(
        (e) => e.kind === "refused" && e.detail === "needs_confirmation",
      ),
    );
  },
);

bothStores(
  "a bigger file replaces the one in use without a question",
  async (env) => {
    const signer = makeTestSigner();
    const id = await env.step((s) => installId(s));
    const small = signer.sign({ id: "a", install_id: id, modules: ["sso"] });
    const big = signer.sign({
      id: "b",
      install_id: id,
      modules: ["sso", "rbac"],
    });
    assert.ok(
      (await env.step((s) => bindLicenseOn(s, small, START, signer.keys))).ok,
    );
    const done = await env.step((s) =>
      bindLicenseOn(s, big, START, signer.keys),
    );
    assert.ok(done.ok);
    assert.deepEqual(done.reductions, []);
  },
);
