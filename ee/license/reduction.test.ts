import assert from "node:assert/strict";
import { test } from "node:test";
import type { LicensePayload } from "./format.ts";
import { describeReduction, rightsReduction } from "./reduction.ts";

const base: LicensePayload = {
  v: 1,
  id: "a",
  kid: "k",
  kind: "enterprise",
  customer: { id: "c", name: "Example Co" },
  install_id: "install-1",
  seats: 50,
  modules: ["sso", "rbac"],
  issued_at: "2027-03-01T00:00:00Z",
  not_before: "2027-03-01T00:00:00Z",
  expires_at: "2028-03-01T00:00:00Z",
};

test("the same or more is no reduction", () => {
  assert.deepEqual(rightsReduction(base, base, "install-1"), []);
  const more = {
    ...base,
    seats: 80,
    modules: ["sso", "rbac", "scim"],
    expires_at: "2029-03-01T00:00:00Z",
  };
  assert.deepEqual(rightsReduction(base, more, "install-1"), []);
});

test("fewer modules, fewer seats and an earlier end are each named", () => {
  const less = {
    ...base,
    seats: 20,
    modules: ["sso"],
    expires_at: "2027-12-01T00:00:00Z",
  };
  const kinds = rightsReduction(base, less, "install-1").map((r) => r.kind);
  assert.deepEqual(kinds, ["modules", "seats", "ends_earlier"]);
});

test("another installation counts once, and a first file for it counts too", () => {
  const other = { ...base, install_id: "install-9" };
  assert.deepEqual(
    rightsReduction(base, other, "install-1").map((r) => r.kind),
    ["other_installation"],
  );
  assert.deepEqual(
    rightsReduction(undefined, other, "install-1").map((r) => r.kind),
    ["other_installation"],
  );
  // The one in use already did not match: loading another that does not match
  // takes nothing more away.
  assert.deepEqual(rightsReduction(other, other, "install-1"), []);
});

test("a staging file over a real one is a reduction, a first staging file is not", () => {
  const staging = { ...base, kind: "staging" as const };
  assert.deepEqual(
    rightsReduction(base, staging, "install-1").map((r) => r.kind),
    ["dry_run"],
  );
  assert.deepEqual(rightsReduction(undefined, staging, "install-1"), []);
});

test("each reduction has a plain sentence", () => {
  const items = rightsReduction(
    base,
    { ...base, seats: 5, modules: [], expires_at: "2027-06-01T00:00:00Z" },
    "install-1",
  );
  const lines = items.map(describeReduction);
  assert.deepEqual(lines, [
    "Turns off sso, rbac.",
    "Lowers the seats from 50 to 5.",
    "Ends earlier, on 2027-06-01 instead of 2028-03-01.",
  ]);
});
