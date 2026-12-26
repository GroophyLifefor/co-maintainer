/** Every permission of the dashboard and the three fixed roles, as data.
 *
 * Kept as plain lists so the Roles page and the docs table can be made from
 * them, and so no screen writes its own admin check: each one asks `can()`
 * (`./can.ts`), which reads only these lists. */

/** Where a permission applies. `server` is the whole installation, `team` one
 * team, `repo` one repository, `self` the signed-in user's own account. */
export type Scope = "server" | "team" | "repo" | "self";

export const PERMISSIONS = [
  { name: "model.manage", scope: "server" },
  { name: "license.manage", scope: "server" },
  { name: "users.manage", scope: "server" },
  { name: "teams.manage", scope: "server" },
  { name: "server.manage", scope: "server" },
  { name: "repos.manage", scope: "server" },
  { name: "audit.view", scope: "server" },
  { name: "cli.manage", scope: "server" },
  { name: "mcp.manage", scope: "server" },
  { name: "team.members", scope: "team" },
  { name: "repo.view", scope: "repo" },
  { name: "repo.configure", scope: "repo" },
  { name: "repo.sync", scope: "repo" },
  { name: "repo.clear", scope: "repo" },
  { name: "review.run", scope: "repo" },
  { name: "self.account", scope: "self" },
] as const satisfies readonly { name: string; scope: Scope }[];

export type Permission = (typeof PERMISSIONS)[number]["name"];

/** Where a role's grant holds.
 *
 * - `everywhere`: every repository and team, without asking what the user
 *   sees.
 * - `visible`: every repository the visibility input lets the user see.
 * - `own-team`: the teams the user leads.
 * - `team-repos`: the repositories of the teams the user leads.
 * - `self`: the user's own account. */
export type Reach =
  | "everywhere"
  | "visible"
  | "own-team"
  | "team-repos"
  | "self";

export type Role = {
  id: "admin" | "member" | "lead";
  name: string;
  scope: Scope;
  /** Who holds the role. */
  heldBy: string;
  grants: readonly { permission: Permission; reach: Reach }[];
};

export const ROLES: readonly Role[] = [
  {
    id: "admin",
    name: "Admin",
    scope: "server",
    heldBy: "users marked as admin",
    grants: PERMISSIONS.map((p) => ({
      permission: p.name,
      reach: "everywhere" as const,
    })),
  },
  {
    id: "member",
    name: "Member",
    scope: "self",
    heldBy: "every listed user, with or without a team",
    grants: [
      { permission: "repo.view", reach: "visible" },
      { permission: "self.account", reach: "self" },
    ],
  },
  {
    id: "lead",
    name: "Team lead",
    scope: "team",
    heldBy: "the leads of a team, on top of Member",
    grants: [
      { permission: "team.members", reach: "own-team" },
      { permission: "repo.configure", reach: "team-repos" },
      { permission: "repo.sync", reach: "team-repos" },
      { permission: "review.run", reach: "team-repos" },
    ],
  },
];

const SCOPES = new Map<string, Scope>(
  PERMISSIONS.map((p) => [p.name, p.scope]),
);

/** The scope of a permission, or undefined for a name that is not one. */
export function scopeOf(permission: string): Scope | undefined {
  return SCOPES.get(permission);
}
