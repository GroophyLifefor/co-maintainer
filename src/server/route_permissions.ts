/** The permission every dashboard route, remote CLI endpoint and MCP tool
 * needs, from the list in `ee/rbac/permissions.ts`.
 *
 * One table, so a route is not added without saying which permission it
 * needs: `src/server/route_permissions.test.ts` fails when a path the server
 * compares is in neither this table nor `OPEN`. With the `rbac` module the
 * middleware (`./permit.ts`) asks `can()` with the permission of the request's
 * route before the handler runs. */
import type { Permission } from "../../ee/rbac/permissions.ts";
import { TOOLS } from "../mcp/local_reviews.ts";
import { getFinding } from "../store/findings.ts";
import { getJob } from "../store/jobs.ts";
import { getReview } from "../store/reviews.ts";

export type RouteRule = {
  method: string;
  /** `:something` stands for a segment that varies. `:owner/:name` is the
   * repository the permission is asked on. */
  path: string;
  permission: Permission;
  /** The repository of a route that names it some other way, such as a job
   * or a finding id. */
  repoOf?: (params: Record<string, string>) => string | undefined;
  /** Authenticated by a remote token, which has no user behind it: the
   * permission is declared, the token itself is what an admin gave out
   * (`cli.manage`). */
  token?: boolean;
};

/** Paths anyone reaches without signing in, and the ones a signed in user
 * always reaches: the session itself. */
export const OPEN = new Set([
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

const jobRepo = (params: Record<string, string>) =>
  getJob(params.job ?? "")?.repo ?? undefined;

const findingRepo = (params: Record<string, string>) => {
  const finding = getFinding(params.finding ?? "");
  return finding ? getReview(finding.review_id)?.repo : undefined;
};

const R = "/repos/:owner/:name";
const A = "/api/repos/:owner/:name";

/** Read pages over every repository (home, activity, findings) need
 * `self.account`, which every listed user holds: what they list is narrowed to
 * the repositories a user sees in the next step, with GitHub's list. Usage
 * needs `cost.view` on any repository, and is narrowed to those. */
export const ROUTES: readonly RouteRule[] = [
  // Pages
  { method: "GET", path: "/", permission: "self.account" },
  { method: "GET", path: "/__ui", permission: "server.manage" },
  { method: "GET", path: "/setup", permission: "server.manage" },
  { method: "GET", path: "/repos/new", permission: "repos.manage" },
  { method: "GET", path: "/activity", permission: "self.account" },
  {
    method: "GET",
    path: "/activity/:job",
    permission: "self.account",
    repoOf: jobRepo,
  },
  { method: "GET", path: "/findings", permission: "self.account" },
  { method: "GET", path: "/usage", permission: "cost.view" },
  { method: "GET", path: "/usage/export.csv", permission: "cost.view" },
  { method: "GET", path: "/analytics", permission: "cost.view" },
  { method: "GET", path: "/settings", permission: "server.manage" },
  // A user's own GitHub link, for every listed user.
  { method: "GET", path: "/settings/account", permission: "self.account" },
  { method: "GET", path: "/auth/github/link", permission: "self.account" },
  // Who can do what, read only.
  { method: "GET", path: "/settings/roles", permission: "self.account" },
  {
    method: "DELETE",
    path: "/api/account/github",
    permission: "self.account",
  },
  // A user's own MCP token.
  {
    method: "POST",
    path: "/api/account/mcp-token",
    permission: "self.account",
  },
  {
    method: "DELETE",
    path: "/api/account/mcp-token",
    permission: "self.account",
  },
  { method: "GET", path: "/settings/users", permission: "users.manage" },
  { method: "POST", path: "/api/users", permission: "users.manage" },
  { method: "PATCH", path: "/api/users/:user", permission: "users.manage" },
  { method: "DELETE", path: "/api/users/:user", permission: "users.manage" },
  {
    method: "DELETE",
    path: "/api/users/:user/github",
    permission: "users.manage",
  },
  { method: "GET", path: "/settings/teams", permission: "team.members" },
  { method: "GET", path: "/settings/teams/:team", permission: "team.members" },
  { method: "POST", path: "/api/teams", permission: "teams.manage" },
  { method: "DELETE", path: "/api/teams/:team", permission: "teams.manage" },
  {
    method: "POST",
    path: "/api/teams/:team/repos",
    permission: "teams.manage",
  },
  {
    method: "DELETE",
    path: "/api/teams/:team/repos",
    permission: "teams.manage",
  },
  {
    method: "POST",
    path: "/api/teams/:team/people",
    permission: "team.members",
  },
  {
    method: "PATCH",
    path: "/api/teams/:team/people/:user",
    permission: "teams.manage",
  },
  {
    method: "DELETE",
    path: "/api/teams/:team/people/:user",
    permission: "team.members",
  },
  { method: "GET", path: "/settings/license", permission: "license.manage" },
  { method: "GET", path: "/settings/audit", permission: "audit.view" },
  { method: "GET", path: "/settings/ai", permission: "model.manage" },
  { method: "GET", path: "/settings/remote", permission: "cli.manage" },
  { method: "GET", path: "/settings/:section", permission: "server.manage" },
  { method: "GET", path: R, permission: "repo.view" },
  { method: "GET", path: `${R}/findings`, permission: "repo.view" },
  { method: "GET", path: `${R}/pushes`, permission: "repo.view" },
  { method: "GET", path: `${R}/pulls`, permission: "repo.view" },
  { method: "GET", path: `${R}/pulls/:pr`, permission: "repo.view" },
  { method: "GET", path: `${R}/remote`, permission: "repo.view" },
  { method: "GET", path: `${R}/knowledge`, permission: "repo.view" },
  { method: "GET", path: `${R}/settings`, permission: "repo.view" },
  { method: "POST", path: "/github/app-manifest", permission: "server.manage" },
  {
    method: "GET",
    path: "/github/app-manifest/callback",
    permission: "server.manage",
  },

  // Dashboard API
  { method: "GET", path: "/api/search", permission: "self.account" },
  { method: "GET", path: "/api/jobs", permission: "self.account" },
  {
    method: "GET",
    path: "/api/jobs/:job",
    permission: "self.account",
    repoOf: jobRepo,
  },
  {
    method: "POST",
    path: "/api/jobs/:job/cancel",
    permission: "review.run",
    repoOf: jobRepo,
  },
  {
    method: "GET",
    path: "/api/jobs/:job/logs/stream",
    permission: "self.account",
    repoOf: jobRepo,
  },
  { method: "GET", path: "/api/repos", permission: "self.account" },
  { method: "POST", path: "/api/repos", permission: "repos.manage" },
  { method: "POST", path: "/api/repos/preview", permission: "repos.manage" },
  {
    method: "POST",
    path: "/api/repos/policy-preview",
    permission: "self.account",
  },
  { method: "GET", path: A, permission: "repo.view" },
  { method: "PATCH", path: A, permission: "repo.configure" },
  { method: "DELETE", path: A, permission: "repos.manage" },
  { method: "POST", path: `${A}/resume`, permission: "repos.manage" },
  { method: "POST", path: `${A}/remake`, permission: "repo.sync" },
  { method: "GET", path: `${A}/knowledge`, permission: "repo.view" },
  { method: "DELETE", path: `${A}/knowledge`, permission: "repo.clear" },
  { method: "GET", path: `${A}/pulls`, permission: "repo.view" },
  { method: "GET", path: `${A}/pulls/:pr`, permission: "repo.view" },
  { method: "POST", path: `${A}/pulls/:pr/review`, permission: "review.run" },
  // Every repository's knowledge: asked without a repository, so only a
  // role that holds Clear everywhere passes.
  { method: "DELETE", path: "/api/knowledge", permission: "repo.clear" },
  { method: "GET", path: "/api/installations", permission: "repos.manage" },
  {
    method: "POST",
    path: "/api/findings/:finding",
    permission: "review.run",
    repoOf: findingRepo,
  },
  { method: "GET", path: "/api/extensions", permission: "server.manage" },
  { method: "POST", path: "/api/extensions", permission: "server.manage" },
  {
    method: "PATCH",
    path: "/api/extensions/:extension",
    permission: "server.manage",
  },
  {
    method: "DELETE",
    path: "/api/extensions/:extension",
    permission: "server.manage",
  },
  { method: "GET", path: "/api/settings", permission: "server.manage" },
  { method: "PUT", path: "/api/settings", permission: "model.manage" },
  {
    method: "POST",
    path: "/api/settings/password",
    permission: "server.manage",
  },
  { method: "POST", path: "/api/settings/test", permission: "model.manage" },
  { method: "GET", path: "/api/activity", permission: "self.account" },
  { method: "GET", path: "/api/activity/stamp", permission: "self.account" },
  { method: "GET", path: "/api/activity/skipped", permission: "self.account" },
  // Failures of many repositories at once: asked without a repository.
  { method: "POST", path: "/api/activity/dismiss", permission: "review.run" },
  { method: "POST", path: "/api/activity/retry", permission: "review.run" },
  { method: "GET", path: "/api/analytics", permission: "cost.view" },
  { method: "GET", path: "/api/remote-tokens", permission: "cli.manage" },
  { method: "POST", path: "/api/remote-tokens", permission: "cli.manage" },
  {
    method: "PATCH",
    path: "/api/remote-tokens/:token",
    permission: "cli.manage",
  },
  {
    method: "DELETE",
    path: "/api/remote-tokens/:token",
    permission: "cli.manage",
  },
  { method: "GET", path: "/api/license", permission: "license.manage" },
  { method: "POST", path: "/api/license", permission: "license.manage" },
  { method: "GET", path: "/api/update", permission: "server.manage" },
  { method: "POST", path: "/api/update", permission: "server.manage" },
  { method: "POST", path: "/api/whats-new", permission: "self.account" },

  // Remote CLI, with a remote token
  {
    method: "POST",
    path: "/api/remote/handshake",
    permission: "review.run",
    token: true,
  },
  {
    method: "GET",
    path: "/api/remote/guides",
    permission: "repo.view",
    token: true,
  },
  {
    method: "POST",
    path: "/api/remote/reviews",
    permission: "review.run",
    token: true,
  },
  {
    method: "POST",
    path: "/api/remote/reviews/:review/sync",
    permission: "review.run",
    token: true,
  },
  {
    method: "DELETE",
    path: "/api/remote/reviews/:review",
    permission: "review.run",
    token: true,
  },
  {
    method: "GET",
    path: "/api/remote/mcp/findings",
    permission: "repo.view",
    token: true,
  },
  {
    method: "GET",
    path: "/api/remote/mcp/findings/:finding",
    permission: "repo.view",
    token: true,
  },
  {
    method: "GET",
    path: "/api/remote/mcp/rules",
    permission: "repo.view",
    token: true,
  },
];

/** Every registered route as `"METHOD /path"` and every MCP tool by its name,
 * with the permission it needs. */
export function declaredPermissions(): { name: string; permission: string }[] {
  return [
    ...ROUTES.map((rule) => ({
      name: `${rule.method} ${rule.path}`,
      permission: rule.permission,
    })),
    ...TOOLS.map((tool) => ({ name: tool.name, permission: tool.permission })),
  ];
}

export type MatchedRoute = {
  rule: RouteRule;
  params: Record<string, string>;
  /** "owner/name", when the route's path names a repository. */
  repo?: string;
};

function matchPattern(
  pattern: string,
  pathname: string,
): Record<string, string> | undefined {
  const want = pattern.split("/");
  const got = pathname.split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const part = want[i]!;
    if (part.startsWith(":")) {
      if (got[i] === "") return undefined;
      try {
        params[part.slice(1)] = decodeURIComponent(got[i]!);
      } catch {
        return undefined;
      }
    } else if (part !== got[i]) {
      return undefined;
    }
  }
  return params;
}

/** The rule of a request: a path written out wins over a pattern, so
 * `/settings/license` is not taken for `/settings/:section`. */
export function routeFor(
  method: string,
  pathname: string,
): MatchedRoute | undefined {
  const exact = ROUTES.find(
    (rule) => rule.method === method && rule.path === pathname,
  );
  let rule = exact;
  let params: Record<string, string> = {};
  if (!rule) {
    for (const candidate of ROUTES) {
      if (candidate.method !== method || !candidate.path.includes(":")) {
        continue;
      }
      const found = matchPattern(candidate.path, pathname);
      if (found) {
        rule = candidate;
        params = found;
        break;
      }
    }
  }
  if (!rule) return undefined;
  return params.owner !== undefined && params.name !== undefined
    ? { rule, params, repo: `${params.owner}/${params.name}` }
    : { rule, params };
}

/** The repository a matched route acts on: the one in its path, or the one
 * of the job or finding it names. Reads the database, so it is asked only
 * for a signed in user. */
export function repoOfRoute(route: MatchedRoute): string | undefined {
  return route.repo ?? route.rule.repoOf?.(route.params);
}
