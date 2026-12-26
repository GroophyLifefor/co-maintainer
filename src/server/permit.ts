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
import { createCan, type RbacUser, type Sees } from "../../ee/rbac/can.ts";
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
import { getRepo, listActiveRepos } from "../store/repos.ts";
import { errorResponse } from "./errors.ts";
import { endListOnlySession, readSessionToken, USERNAME } from "./auth.ts";
import { forbidden, notFound } from "./pages/layout.ts";
import { OPEN, repoOfRoute, routeFor } from "./route_permissions.ts";
import { setAnswers, type Answers } from "./allows.ts";

export const REFUSAL = "Your role does not allow this.";

const REPO_MISSING = "That repository is not on this server.";

/** Until GitHub is asked, a user sees the repositories on this server. */
export const seesServerRepos: Sees = (_user, repo) =>
  getRepo(repo)?.active === 1;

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
};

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
  if (route?.rule.token) return undefined;
  const login = await session();
  if (login === undefined) return undefined;
  const state = peekLicenseState(getAppDb(), Date.now(), deps.licenseKeys);
  if (!requireModule(state, RBAC_MODULE)) {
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
  // A page asks about every repository, each with several permissions: the
  // visibility of one is read once per request.
  const sees = deps.sees ?? seesServerRepos;
  const seen = new Map<string, boolean | Promise<boolean>>();
  const can = createCan(readRbacModel(), (who, name) => {
    const key = name.toLowerCase();
    if (!seen.has(key)) seen.set(key, sees(who, name));
    return seen.get(key)!;
  });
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
  if (!(await can(user, permission, asked))) return refuse();
  return undefined;
}
