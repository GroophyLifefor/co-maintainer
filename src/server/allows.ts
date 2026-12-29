/** What the signed in user may do in this request, for the pages: a control or
 * a menu item is shown only when the same `can()` answer the server gives its
 * request is yes. The middleware (`./permit.ts`) fills it in. Without the
 * `rbac` module it stays empty and everything is shown. */
import { AsyncLocalStorage } from "node:async_hooks";
import { scopeOf, type Permission } from "../../ee/rbac/permissions.ts";
import { routeFor } from "./route_permissions.ts";
import { inRepoScope, seesAnyCost } from "../util/repo_scope.ts";

export type Answers = {
  /** Server and own-account permissions, and repository permissions asked
   * without a repository (held everywhere). */
  plain: Set<Permission>;
  /** Repository permissions per repository, by lower-case name. */
  repos: Map<string, Set<Permission>>;
  /** The teams a team permission holds on. A team permission is in `plain`
   * when it holds on any team. */
  teams: Set<number>;
};

/** Whether the signed in user may read a repository, asked the way the
 * middleware asks a read of it. Set only when the `rbac` module is open and
 * the user is not an admin. */
export type Viewer = (repo: string) => Promise<boolean>;

const scope = new AsyncLocalStorage<{ answers?: Answers; viewer?: Viewer }>();

/** Runs one request with room for its answers. */
export function inPermitScope<T>(fn: () => T): T {
  return scope.run({}, () => inRepoScope(fn));
}

export function setAnswers(answers: Answers): void {
  const store = scope.getStore();
  if (store) store.answers = answers;
}

export function setViewer(viewer: Viewer): void {
  const store = scope.getStore();
  if (store) store.viewer = viewer;
}

/** The check a repository a user names must pass, or undefined when every
 * name is accepted (an admin, no `rbac` module, the CLI). */
export function viewer(): Viewer | undefined {
  return scope.getStore()?.viewer;
}

/** Whether the user holds `permission`, on `repo` for a repository
 * permission and on `team` for a team one. Always yes without the `rbac`
 * module. */
export function allows(
  permission: Permission,
  repo?: string,
  team?: number,
): boolean {
  const answers = scope.getStore()?.answers;
  if (!answers) return true;
  if (scopeOf(permission) === "repo" && repo !== undefined) {
    return answers.repos.get(repo.toLowerCase())?.has(permission) === true;
  }
  if (scopeOf(permission) === "team" && team !== undefined) {
    return answers.teams.has(team);
  }
  return answers.plain.has(permission);
}

/** Whether a link to a page is shown: the permission its route names. */
export function allowsPage(href: string): boolean {
  const path = href.split(/[?#]/)[0]!;
  const route = routeFor("GET", path);
  if (!route) return true;
  // A page over every repository's costs opens with one of them.
  if (route.rule.permission === "cost.view") return seesAnyCost();
  return allows(route.rule.permission, route.repo);
}
