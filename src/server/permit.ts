/** The one middleware that asks `can()` before a handler runs, and the answer
 * pages read to show only the controls the user may use.
 *
 * Without the `rbac` module nothing is asked and everything works as before.
 * With it, every request of a signed in user is checked against the
 * permission its route names (`./route_permissions.ts`):
 *
 * - a repository the user cannot see answers 404, the same as one that does
 *   not exist, so its existence is not revealed.
 * - a refused request on a repository the user sees, or on a server setting,
 *   answers 403 with `REFUSAL`.
 * - a route the table does not name answers 404. */
import {
  PERMISSIONS,
  scopeOf,
  type Permission,
} from "../../ee/rbac/permissions.ts";
import {
  createCan,
  leadsRepo,
  type RbacUser,
  type Sees,
} from "../../ee/rbac/can.ts";
import {
  RBAC_MODULE,
  readRbacModel,
  signedInUser,
  touchUser,
} from "../../ee/rbac/users.ts";
import { requireModule } from "../../ee/license/gate.ts";
import { peekLicenseState } from "../../ee/license/bind.ts";
import type { PublicKeys } from "../../ee/license/format.ts";
import { getAppDb } from "../store/app_db.ts";
import { getRepo, listActiveRepos, listAllRepoRows } from "../store/repos.ts";
import { hideCosts, seesAnyCost, setRepoView } from "../util/repo_scope.ts";
import {
  refreshRepoAccess,
  repoAccessPending,
  userAccess,
  type UserAccess,
} from "../services/repo_access.ts";
import { githubClient } from "../services/github_account.ts";
import { renderAccessCheck } from "./pages/home.ts";
import type { GithubClientCredentials } from "../github/oauth.ts";
import { errorResponse } from "./errors.ts";
import { endListOnlySession, readSessionToken, USERNAME } from "./auth.ts";
import { forbidden, notFound } from "./pages/layout.ts";
import { OPEN, repoOfRoute, routeFor } from "./route_permissions.ts";
import { setAnswers, setViewer, type Answers } from "./allows.ts";

export const REFUSAL = "Your role does not allow this.";

const REPO_MISSING = "That repository is not on this server.";

const REPO_PERMISSIONS = PERMISSIONS.filter((p) => p.scope === "repo").map(
  (p) => p.name,
);

async function answer(
  can: ReturnType<typeof createCan>,
  user: RbacUser,
  repos: string[],
): Promise<Answers> {
  const plain = new Set<Permission>();
  for (const { name } of PERMISSIONS) {
    if (await can(user, name)) plain.add(name);
  }
  const byRepo = new Map<string, Set<Permission>>();
  for (const repo of repos) {
    const key = repo.toLowerCase();
    if (byRepo.has(key)) continue;
    const held = new Set<Permission>();
    for (const name of REPO_PERMISSIONS) {
      if (await can(user, name, repo)) held.add(name);
    }
    byRepo.set(key, held);
  }
  return { plain, repos: byRepo };
}

export type PermitDeps = {
  licenseKeys?: PublicKeys;
  sees?: Sees;
  githubOAuth?: GithubClientCredentials;
  githubApp?: { appId: string; privateKeyPem: string };
  /** The public repositories of the server, beside the user's own list. */
  publicRepos: (
    own: ReadonlySet<string>,
    app: PermitDeps["githubApp"],
  ) => Promise<Set<string>>;
};

/** A user who is not an admin sees the repositories GitHub lists for their
 * linked account, and the public ones of this server. A deactivated one is
 * seen only by a read, for its past reviews: nothing is run or changed on it. */
async function githubView(
  userId: number,
  deps: PermitDeps,
  reading: boolean,
): Promise<{ sees: Sees; reads: Sees; access: UserAccess }> {
  const access = await userAccess(userId, deps.githubOAuth);
  const open = await deps.publicRepos(access.repos, deps.githubApp);
  const view =
    (asRead: boolean): Sees =>
    (_user, repo) => {
      const name = repo.toLowerCase();
      if (!access.repos.has(name) && !open.has(name)) return false;
      const row = getRepo(repo);
      return row !== undefined && (asRead || row.active === 1);
    };
  return { sees: view(reading), reads: view(true), access };
}

/** Whether a browser is opening the page, not a script asking for it. A
 * browser sends the first header over HTTPS and localhost, the second over
 * plain HTTP too. */
function isNavigation(request: Request): boolean {
  return (
    request.headers.get("sec-fetch-mode") === "navigate" ||
    request.headers.get("upgrade-insecure-requests") === "1"
  );
}

function rbacOpen(deps: PermitDeps): boolean {
  const state = peekLicenseState(getAppDb(), Date.now(), deps.licenseKeys);
  return requireModule(state, RBAC_MODULE);
}

/** The refusal of a request, or undefined to let its handler run. `session`
 * reads the signed in user's login. Without one the handlers answer (sign-in
 * page or 401). */
export async function authorize(
  request: Request,
  url: URL,
  session: () => Promise<string | undefined>,
  deps: PermitDeps,
): Promise<Response | undefined> {
  if (OPEN.has(url.pathname)) return undefined;
  const route = routeFor(request.method, url.pathname);
  if (route?.rule.token) {
    // A remote token has no user behind it, so no cost goes out with a sync.
    // Only the sync: a submit starts a job, which would carry this with it.
    if (route.rule.path.endsWith("/sync") && rbacOpen(deps)) hideCosts();
    return undefined;
  }
  const login = await session();
  if (login === undefined) return undefined;
  if (!rbacOpen(deps)) {
    const token = readSessionToken(request);
    if (token) await endListOnlySession(token);
    return undefined;
  }

  const page = !url.pathname.startsWith("/api/");
  const missing = (message: string) =>
    page
      ? notFound(login, message, undefined)
      : // No request id: the answer for a hidden repository must be the
        // same, byte for byte, as for one that does not exist.
        new Response(
          JSON.stringify({ error: { code: "not_found", message } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
  const refuse = () =>
    page ? forbidden(login, REFUSAL) : errorResponse(403, "forbidden", REFUSAL);

  const user = signedInUser(login, login === USERNAME);
  if (user) touchUser(user.id);
  // The Repositories list of a browser does not stay blank while GitHub is
  // asked: it says so first.
  if (
    user &&
    !user.isAdmin &&
    !deps.sees &&
    url.pathname === "/" &&
    request.method === "GET" &&
    isNavigation(request) &&
    (await repoAccessPending(user.id, deps.githubOAuth))
  ) {
    void refreshRepoAccess(user.id, githubClient(deps.githubOAuth));
    return renderAccessCheck();
  }
  // A page asks about every repository, each with several permissions: the
  // visibility of one is read once per request.
  const github =
    user && !user.isAdmin && !deps.sees
      ? await githubView(user.id, deps, request.method === "GET")
      : undefined;
  const sees = deps.sees ?? github?.sees ?? (() => false);
  const seen = new Map<string, boolean | Promise<boolean>>();
  const model = readRbacModel();
  const can = createCan(model, (who, name) => {
    const key = name.toLowerCase();
    if (!seen.has(key)) seen.set(key, sees(who, name));
    return seen.get(key)!;
  });
  // A repository the user names in a request (a companion) must be one they
  // could read: the same answer as a GET of it.
  if (user && !user.isAdmin) {
    const reads = createCan(model, deps.sees ?? github?.reads ?? (() => false));
    setViewer((name) => reads(user, "repo.view", name));
  }
  // Every list narrows to what the user sees. Only for requests that start no
  // job: a job would carry the narrowing into its own work.
  const lists =
    request.method === "GET" || url.pathname === "/api/activity/dismiss";
  if (user && !user.isAdmin && lists) {
    const visible = new Set<string>();
    const led = new Set<string>();
    const costs = new Set<string>();
    for (const { full_name } of listAllRepoRows()) {
      if (!(await can(user, "repo.view", full_name))) continue;
      visible.add(full_name.toLowerCase());
      if (leadsRepo(model, user, full_name)) led.add(full_name.toLowerCase());
      if (await can(user, "cost.view", full_name)) {
        costs.add(full_name.toLowerCase());
      }
    }
    setRepoView({
      // Usage counts and totals only what the user may see the cost of.
      visible: route?.rule.permission === "cost.view" ? costs : visible,
      led,
      costs,
      linked: github?.access.linked ?? true,
      failed: github?.access.failed ?? false,
      sso: github?.access.sso ?? false,
    });
  }
  // A page's menu and controls read the answers, the refusal pages too, and
  // so does the Ctrl K palette.
  if (page || url.pathname === "/api/search") {
    const repos = listActiveRepos().map((row) => row.full_name);
    if (route?.repo !== undefined) repos.push(route.repo);
    setAnswers(
      user
        ? await answer(can, user, repos)
        : { plain: new Set(), repos: new Map() },
    );
  }

  if (!route) {
    return page
      ? missing(`Nothing is at ${url.pathname}.`)
      : errorResponse(404, "not_found", `no route for ${url.pathname}`);
  }
  if (!user) return refuse();
  const { permission } = route.rule;
  const repo = repoOfRoute(route);
  if (repo !== undefined && !(await can(user, "repo.view", repo))) {
    return missing(REPO_MISSING);
  }
  const asked = scopeOf(permission) === "repo" ? repo : undefined;
  // A `cost.view` route that names no repository opens with any one of them.
  const held =
    permission === "cost.view" && repo === undefined
      ? user.isAdmin || seesAnyCost()
      : await can(user, permission, asked);
  if (!held) return refuse();
  return undefined;
}
