import assert from "node:assert/strict";
import { test } from "node:test";
import { createModuleRegistry, requireModule } from "./gate.ts";
import type { LicenseState, LicenseStatus } from "./state.ts";

function state(status: LicenseStatus, modules: string[]): LicenseState {
  return { status, modules, dryRun: false, notes: [], effectiveAt: 0 };
}

test("a module is open only while the state lists it", () => {
  assert.equal(requireModule(undefined, "sso"), false);
  assert.equal(requireModule(state("none", []), "sso"), false);
  assert.equal(requireModule(state("active", ["sso"]), "sso"), true);
  assert.equal(requireModule(state("active", ["sso"]), "rbac"), false);
  assert.equal(requireModule(state("expired-warn", ["sso"]), "sso"), true);
});

test("on free, pending and invalid states no module registers", () => {
  for (const status of ["none", "invalid", "pending", "free"] as const) {
    const registry = createModuleRegistry();
    let calls = 0;
    registry.declare("sso", { register: () => calls++ });
    registry.sync(state(status, []));
    assert.equal(calls, 0, status);
    assert.deepEqual(registry.open(), [], status);
  }
});

test("a module registers once, closes when it leaves the list and opens again", () => {
  const registry = createModuleRegistry();
  const log: string[] = [];
  registry.declare("sso", {
    register: () => log.push("on"),
    unregister: () => log.push("off"),
  });
  registry.sync(state("active", ["sso"]));
  registry.sync(state("active", ["sso"]));
  assert.deepEqual(log, ["on"]);
  registry.sync(state("active", []));
  assert.deepEqual(log, ["on", "off"]);
  assert.deepEqual(registry.open(), []);
  registry.sync(state("active", ["sso"]));
  assert.deepEqual(log, ["on", "off", "on"]);
});

test("a module that throws does not stop the others", () => {
  const registry = createModuleRegistry();
  registry.declare("sso", {
    register: () => {
      throw new Error("broken");
    },
  });
  registry.declare("rbac", { register: () => {} });
  registry.sync(state("active", ["sso", "rbac"]));
  assert.deepEqual(registry.open(), ["rbac"]);
});

test("a module whose unregister hook throws is tried again on the next sync", () => {
  const registry = createModuleRegistry();
  let fail = true;
  const log: string[] = [];
  registry.declare("sso", {
    register: () => log.push("on"),
    unregister: () => {
      log.push("off");
      if (fail) throw new Error("hook failed");
    },
  });
  registry.sync(state("active", ["sso"]));
  registry.sync(state("active", []));
  assert.deepEqual(registry.open(), ["sso"]);
  fail = false;
  registry.sync(state("active", []));
  assert.deepEqual(log, ["on", "off", "off"]);
  assert.deepEqual(registry.open(), []);
});
