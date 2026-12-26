/** Every dashboard route, MCP tool and remote CLI endpoint names one
 * permission of the list, so none is added without saying which one it needs.
 *
 * The interface this test expects in `./route_permissions.ts`:
 *
 * - `declaredPermissions()` returns every registered route and tool as
 *   `{ name, permission }`. The name of a route is `"METHOD /path"`, with
 *   `:something` for a segment that varies. The name of an MCP tool is the
 *   tool's name. The permission is a name from `ee/rbac/permissions.ts`.
 *
 * Routes anyone reaches without signing in (sign-in, the webhook, health and
 * static files) are listed in `OPEN` and need no permission. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PERMISSIONS } from "../../ee/rbac/permissions.ts";
import { TOOLS } from "../mcp/local_reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { declaredPermissions } from "./route_permissions.ts";

isolateTestFile();

const ROUTES = [
  "GET /",
  "GET /setup",
  "GET /repos/new",
  "GET /activity",
  "GET /activity/job-1",
  "GET /findings",
  "GET /usage",
  "GET /usage/export.csv",
  "GET /analytics",
  "GET /settings",
  "GET /settings/license",
  "GET /settings/audit",
  "GET /settings/ai",
  "GET /repos/o/r",
  "GET /repos/o/r/findings",
  "GET /repos/o/r/pushes",
  "GET /repos/o/r/pulls",
  "GET /repos/o/r/pulls/7",
  "GET /repos/o/r/remote",
  "GET /repos/o/r/knowledge",
  "GET /repos/o/r/settings",
  "POST /github/app-manifest",
  "GET /github/app-manifest/callback",
  "GET /api/search",
  "GET /api/jobs",
  "GET /api/jobs/job-1",
  "POST /api/jobs/job-1/cancel",
  "GET /api/jobs/job-1/logs/stream",
  "GET /api/repos",
  "POST /api/repos",
  "POST /api/repos/preview",
  "POST /api/repos/policy-preview",
  "GET /api/repos/o/r",
  "PATCH /api/repos/o/r",
  "DELETE /api/repos/o/r",
  "POST /api/repos/o/r/resume",
  "POST /api/repos/o/r/remake",
  "GET /api/repos/o/r/knowledge",
  "DELETE /api/repos/o/r/knowledge",
  "GET /api/repos/o/r/pulls",
  "GET /api/repos/o/r/pulls/7",
  "POST /api/repos/o/r/pulls/7/review",
  "DELETE /api/knowledge",
  "GET /api/installations",
  "POST /api/findings/finding-1",
  "GET /api/extensions",
  "POST /api/extensions",
  "PATCH /api/extensions/one",
  "DELETE /api/extensions/one",
  "GET /api/settings",
  "PUT /api/settings",
  "POST /api/settings/password",
  "POST /api/settings/test",
  "GET /api/activity",
  "GET /api/activity/stamp",
  "GET /api/activity/skipped",
  "POST /api/activity/dismiss",
  "POST /api/activity/retry",
  "GET /api/analytics",
  "GET /api/remote-tokens",
  "POST /api/remote-tokens",
  "PATCH /api/remote-tokens/token-1",
  "DELETE /api/remote-tokens/token-1",
  "GET /api/license",
  "POST /api/license",
  "GET /api/update",
  "POST /api/update",
  "POST /api/whats-new",
  "POST /api/remote/handshake",
  "GET /api/remote/guides",
  "POST /api/remote/reviews",
  "POST /api/remote/reviews/job-1/sync",
  "DELETE /api/remote/reviews/job-1",
  "GET /api/remote/mcp/findings",
  "GET /api/remote/mcp/findings/finding-1",
  "GET /api/remote/mcp/rules",
];

/** Paths that need no permission. */
const OPEN = new Set([
  "/api/health",
  "/github/webhook",
  "/styles.css",
  "/client.js",
  "/logo.png",
  "/dashboard",
  "/login",
  "/login/link",
  "/auth/github",
  "/auth/github/callback",
  "/logout",
  "/api/login",
  "/api/logout",
  "/api/me",
]);

function matches(pattern: string, path: string): boolean {
  const want = pattern.split("/");
  const got = path.split("/");
  return (
    want.length === got.length &&
    want.every((part, i) =>
      part.startsWith(":") ? got[i] !== "" : part === got[i],
    )
  );
}

function declaredFor(route: string) {
  const [method, path] = route.split(" ") as [string, string];
  const all = declaredPermissions();
  const exact = all.find((entry) => entry.name === route);
  return (
    exact ??
    all.find((entry) => {
      const [m, pattern] = entry.name.split(" ");
      return m === method && pattern !== undefined && matches(pattern, path);
    })
  );
}

const NAMES = new Set<string>(PERMISSIONS.map((p) => p.name));

test("every registered route and tool has a permission name", () => {
  const unnamed = declaredPermissions()
    .filter((entry) => !NAMES.has(entry.permission))
    .map((entry) => entry.name);
  assert.deepEqual(unnamed, [], `no permission name: ${unnamed.join(", ")}`);
});

test("every dashboard route and remote endpoint is registered", () => {
  const missing = ROUTES.filter((route) => !declaredFor(route));
  assert.deepEqual(missing, [], `not registered: ${missing.join(", ")}`);
});

test("every MCP tool is registered", () => {
  const declared = new Set(declaredPermissions().map((entry) => entry.name));
  const missing = TOOLS.map((tool) => tool.name).filter(
    (name) => !declared.has(name),
  );
  assert.deepEqual(missing, [], `not registered: ${missing.join(", ")}`);
});

/** A path compared in the server's code and registered nowhere is a new route
 * that did not say which permission it needs. */
test("every path the server compares is registered or open", () => {
  const root = import.meta.dirname;
  const files = [
    "app.ts",
    "pages/router.ts",
    "../remote/server/routes.ts",
    ...readdirSync(join(root, "api"))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => `api/${file}`),
  ];
  const paths = files.flatMap((file) =>
    [
      ...readFileSync(join(root, file), "utf8").matchAll(
        /pathname\s*===\s*["'](\/[^"']*)["']/g,
      ),
    ].map((found) => found[1]!),
  );
  const registered = declaredPermissions().map(
    (entry) => entry.name.split(" ")[1],
  );
  const unregistered = [...new Set(paths)].filter(
    (path) =>
      !OPEN.has(path) &&
      path !== "/__ui" &&
      !registered.some((pattern) => pattern && matches(pattern, path)),
  );
  assert.deepEqual(
    unregistered,
    [],
    `no permission name: ${unregistered.join(", ")}`,
  );
});

test("the routes the list names ask for that permission", () => {
  const expected: [string, string][] = [
    ["PATCH /api/repos/o/r", "repo.configure"],
    ["POST /api/repos/o/r/remake", "repo.sync"],
    ["DELETE /api/repos/o/r/knowledge", "repo.clear"],
    ["POST /api/repos/o/r/pulls/7/review", "review.run"],
    ["POST /api/activity/retry", "review.run"],
    ["PUT /api/settings", "model.manage"],
    ["GET /settings/license", "license.manage"],
    ["POST /api/license", "license.manage"],
  ];
  for (const [route, permission] of expected) {
    assert.equal(declaredFor(route)?.permission, permission, route);
  }
});
