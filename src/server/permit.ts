/** The one middleware that asks `can()` before a handler runs, and the answer
 * pages read to show only the controls the user may use.
 *
 * Without the `rbac` module nothing is asked. On a server that has users from
 * it, only the sessions of admins last. With it, every request of a signed in user is checked against the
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
  findUser,
  hasUsers,
  RBAC_MODULE,
  readRbacModel,
  signedInUser,
  touchUser,
} from "../../ee/rbac/users.ts";
import { listTeams } from "../../ee/rbac/teams.ts";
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
import { logout, readSessionToken, USERNAME } from "./auth.ts";
import { forbidden, notFound } from "./pages/layout.ts";
import { OPEN, repoOfRoute, routeFor } from "./route_permissions.ts";
import { allows, setAnswers, setViewer, type Answers } from "./allows.ts";

export const REFUSAL = "Your role does not allow this.";

const REPO_MISSING = "That repository is not on this server.";

const REPO_PERMISSIONS = PERMISSIONS.filter((p) => p.scope === "repo").map(
  (p) => p.name,
);

async function answer(
  can: ReturnType<typeof createCan>,
  user: RbacUser,
  repos: string[],
  teamIds: number[],
): Promise<Answers> {
  const plain = new Set<Permission>();
  const teams = new Set<number>();
  for (const { name, scope } of PERMISSIONS) {
    if (await can(user, name)) plain.add(name);
    if (scope !== "team") continue;
    for (const team of teamIds) {
      if (!(await can(user, name, undefined, team))) continue;
      teams.add(team);
      plain.add(name);
    }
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
  return { plain, repos: byRepo, teams };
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

/** Whether the user can see the repository on their dashboard, asked for a
 * request with no session: their own MCP token. */
export async function userSeesRepo(
  userId: number,
  repo: string,
  deps: PermitDeps,
): Promise<boolean> {
  const row = findUser(userId);
  if (!row) return false;
  const sees: Sees = row.isAdmin
    ? () => false
    : (deps.sees ?? (await githubView(userId, deps, true)).sees);
  return await createCan(readRbacModel(), sees)(row, "repo.view", repo);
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

type User = NonNullable<ReturnType<typeof signedInUser>>;
type Route = NonNullable<ReturnType<typeof routeFor>>;
type Can = ReturnType<typeof createCan>;
type RbacModel = ReturnType<typeof readRbacModel>;
type GithubView = Awaited<ReturnType<typeof githubView>>;

/** A remote token has no user behind it, so no cost goes out with a sync.
 * Only the sync: a submit starts a job, which would carry this with it. */
function permitTokenRoute(path: string, deps: PermitDeps): void {
  if (path.endsWith("/sync") && rbacOpen(deps)) hideCosts();
}

/** Without the `rbac` module only the sessions of admins last on a server
 * that has users from it. */
async function endSessionWithoutRbac(
  request: Request,
  login: string,
): Promise<void> {
  const token = readSessionToken(request);
  if (
    token &&
    hasUsers() &&
    !signedInUser(login, login === USERNAME)?.isAdmin
  ) {
    await logout(token);
  }
}

/** The answer for something that is not there, or that the user must not
 * learn is there. */
function missingAnswer(
  login: string,
  page: boolean,
  message: string,
): Response {
  return page
    ? notFound(login, message, undefined)
    : // No request id: the answer for a hidden repository must be the
      // same, byte for byte, as for one that does not exist.
      new Response(JSON.stringify({ error: { code: "not_found", message } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
}

function refusedAnswer(login: string, page: boolean): Response {
  return page
    ? forbidden(login, REFUSAL)
    : errorResponse(403, "forbidden", REFUSAL);
}

/** The Repositories list of a browser does not stay blank while GitHub is
 * asked: it says so first. */
async function accessCheckNotice(
  request: Request,
  url: URL,
  user: User | undefined,
  deps: PermitDeps,
): Promise<Response | undefined> {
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
  return undefined;
}

/** `can()` for this request. A page asks about every repository, each with
 * several permissions: the visibility of one is read once per request. */
async function requestCan(
  request: Request,
  user: User | undefined,
  deps: PermitDeps,
): Promise<{ can: Can; model: RbacModel; github: GithubView | undefined }> {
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
  return { can, model, github };
}

/** A repository the user names in a request (a companion) must be one they
 * could read: the same answer as a GET of it. */
function checkNamedRepos(
  model: RbacModel,
  user: User,
  github: GithubView | undefined,
  deps: PermitDeps,
): void {
  const reads = createCan(model, deps.sees ?? github?.reads ?? (() => false));
  setViewer((name) => reads(user, "repo.view", name));
}

/** Every list narrows to what the user sees. */
async function narrowLists(
  can: Can,
  model: RbacModel,
  user: User,
  github: GithubView | undefined,
): Promise<void> {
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
    visible,
    led,
    costs,
    linked: github?.access.linked ?? true,
    failed: github?.access.failed ?? false,
    sso: github?.access.sso ?? false,
  });
}

/** A page's menu and controls read the answers, the refusal pages too, and
 * so does the Ctrl K palette. A team request reads them too: what it may
 * change depends on who asks (`./api/teams.ts`). */
async function answerPage(
  url: URL,
  route: Route | undefined,
  user: User | undefined,
  can: Can,
): Promise<void> {
  const page = !url.pathname.startsWith("/api/");
  const teamIds = listTeams().map((team) => team.id);
  const onTeam =
    route !== undefined && scopeOf(route.rule.permission) === "team";
  if (page || onTeam || url.pathname === "/api/search") {
    const repos = listActiveRepos().map((row) => row.full_name);
    if (route?.repo !== undefined) repos.push(route.repo);
    setAnswers(
      user
        ? await answer(can, user, repos, teamIds)
        : { plain: new Set(), repos: new Map(), teams: new Set() },
    );
  }
}

/** The permission the route names, asked on its repository or team. */
async function permitRoute(
  route: Route,
  user: User,
  can: Can,
  login: string,
  page: boolean,
): Promise<Response | undefined> {
  const { permission } = route.rule;
  const repo = repoOfRoute(route);
  if (repo !== undefined && !(await can(user, "repo.view", repo))) {
    return missingAnswer(login, page, REPO_MISSING);
  }
  // A team permission is asked on the team the path names. The list of teams
  // names none: any team the user holds it on opens it.
  if (scopeOf(permission) === "team") {
    const { team } = route.params;
    const held =
      team === undefined
        ? allows(permission)
        : await can(user, permission, undefined, Number(team));
    return held ? undefined : refusedAnswer(login, page);
  }
  const asked = scopeOf(permission) === "repo" ? repo : undefined;
  // A `cost.view` route that names no repository opens with any one of them.
  const held =
    permission === "cost.view" && repo === undefined
      ? user.isAdmin || seesAnyCost()
      : await can(user, permission, asked);
  if (!held) return refusedAnswer(login, page);
  return undefined;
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
    permitTokenRoute(route.rule.path, deps);
    return undefined;
  }
  const login = await session();
  if (login === undefined) return undefined;
  if (!rbacOpen(deps)) {
    await endSessionWithoutRbac(request, login);
    return undefined;
  }

  const page = !url.pathname.startsWith("/api/");
  const user = signedInUser(login, login === USERNAME);
  if (user) touchUser(user.id);
  const notice = await accessCheckNotice(request, url, user, deps);
  if (notice) return notice;
  const { can, model, github } = await requestCan(request, user, deps);
  if (user && !user.isAdmin) checkNamedRepos(model, user, github, deps);
  // Only for requests that start no job: a job would carry the narrowing into
  // its own work.
  const lists =
    request.method === "GET" || url.pathname === "/api/activity/dismiss";
  if (user && !user.isAdmin && lists) {
    await narrowLists(can, model, user, github);
  }
  await answerPage(url, route, user, can);

  if (!route) {
    return page
      ? missingAnswer(login, page, `Nothing is at ${url.pathname}.`)
      : errorResponse(404, "not_found", `no route for ${url.pathname}`);
  }
  if (!user) return refusedAnswer(login, page);
  return await permitRoute(route, user, can, login, page);
}
