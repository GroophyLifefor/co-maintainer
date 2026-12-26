import { test } from "node:test";
import assert from "node:assert/strict";
import { ROUTES } from "./route_permissions.ts";

test("every route that names a job or a finding says whose repository it is", () => {
  const missing = ROUTES.filter(
    (rule) => !rule.token && /:(job|finding)\b/.test(rule.path) && !rule.repoOf,
  ).map((rule) => `${rule.method} ${rule.path}`);
  assert.deepEqual(missing, []);
});
