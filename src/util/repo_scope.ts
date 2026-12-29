/** Which repositories the signed in user of this request may see in a list.
 * The permission middleware (`../server/permit.ts`) fills it in for a user
 * who is not an admin, and every read model behind a list narrows to it.
 * Outside a request, for an admin and without the `rbac` module it is empty
 * and nothing is narrowed: background jobs read everything. */
import { AsyncLocalStorage } from "node:async_hooks";

export type RepoView = {
  /** Repository names in lower case. */
  visible: ReadonlySet<string>;
  /** The repositories among them of a team the user leads, in lower case. */
  led: ReadonlySet<string>;
  /** The repositories whose costs the user may see, in lower case. */
  costs: ReadonlySet<string>;
  /** Whether the user has a working GitHub link. */
  linked: boolean;
  /** GitHub could not be asked and the stored list is too old to use. */
  failed: boolean;
  /** GitHub left out organizations that need a SAML SSO sign-in. */
  sso: boolean;
};

const scope = new AsyncLocalStorage<{ view?: RepoView; noCosts?: true }>();

/** Runs one request with room for its view. */
export function inRepoScope<T>(fn: () => T): T {
  return scope.run({}, fn);
}

export function setRepoView(view: RepoView): void {
  const store = scope.getStore();
  if (store) store.view = view;
}

/** For a request with no user behind it, so nobody holds `cost.view`. */
export function hideCosts(): void {
  const store = scope.getStore();
  if (store) store.noCosts = true;
}

/** Whether a response may carry what this repository cost. Yes for an admin,
 * outside a request and without the `rbac` module. */
export function seesCost(repo: string | null | undefined): boolean {
  if (scope.getStore()?.noCosts) return false;
  const view = repoView();
  if (!view) return true;
  return repo ? view.costs.has(repo.toLowerCase()) : false;
}

/** Whether there is any cost to show: the Usage page and its link. */
export function seesAnyCost(): boolean {
  const view = repoView();
  return view ? view.costs.size > 0 : true;
}

/** Runs `fn` with lists narrowed to the repositories whose costs the user may
 * see: what Usage counts and totals. The menu around it is not narrowed. */
export function withinCosts<T>(fn: () => T): T {
  const view = repoView();
  return view
    ? scope.run({ view: { ...view, visible: view.costs } }, fn)
    : fn();
}

export function repoView(): RepoView | undefined {
  return scope.getStore()?.view;
}

/** Whether a list may name this repository. A row with no repository is shown
 * only when nothing is narrowed. */
export function canList(repo: string | null | undefined): boolean {
  const view = repoView();
  if (!view) return true;
  return repo ? view.visible.has(repo.toLowerCase()) : false;
}

/** The same question for a query: a clause on `column` and its parameters, or
 * nothing when the list is not narrowed. */
export function repoScopeSql(column: string): {
  clause: string | undefined;
  params: string[];
} {
  const view = repoView();
  return view
    ? {
        clause: `lower(${column}) IN (SELECT value FROM json_each(?))`,
        params: [JSON.stringify([...view.visible])],
      }
    : { clause: undefined, params: [] };
}
