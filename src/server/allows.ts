/** What the signed in user may do in this request, for the pages: a control or
 * a menu item is shown only when the same `can()` answer the server gives its
 * request is yes. The middleware (`./permit.ts`) fills it in. Without the
 * `rbac` module it stays empty and everything is shown. */
import { AsyncLocalStorage } from "node:async_hooks";
import { scopeOf, type Permission } from "../../ee/rbac/permissions.ts";
import { routeFor } from "./route_permissions.ts";
import { inRepoScope } from "../util/repo_scope.ts";

export type Answers = {
  /** Server and own-account permissions, and repository permissions asked
   * without a repository (held everywhere). */
  plain: Set<Permission>;
  /** Repository permissions per repository, by lower-case name. */
  repos: Map<string, Set<Permission>>;
};

const scope = new AsyncLocalStorage<{ answers?: Answers }>();

/** Runs one request with room for its answers. */
export function inPermitScope<T>(fn: () => T): T {
  return scope.run({}, () => inRepoScope(fn));
}

export function setAnswers(answers: Answers): void {
  const store = scope.getStore();
  if (store) store.answers = answers;
}

/** Whether the user holds `permission`, on `repo` for a repository
 * permission. Always yes without the `rbac` module. */
export function allows(permission: Permission, repo?: string): boolean {
  const answers = scope.getStore()?.answers;
  if (!answers) return true;
  if (scopeOf(permission) === "repo" && repo !== undefined) {
    return answers.repos.get(repo.toLowerCase())?.has(permission) === true;
  }
  return answers.plain.has(permission);
}

/** Whether a link to a page is shown: the permission its route names. */
export function allowsPage(href: string): boolean {
  const path = href.split(/[?#]/)[0]!;
  const route = routeFor("GET", path);
  return route ? allows(route.rule.permission, route.repo) : true;
}
