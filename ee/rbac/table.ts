/** Who can do what, as table rows: one per permission, made from the lists in
 * `./permissions.ts` on each call. The Roles page and the docs table are both
 * this, so neither can drift from what `can()` (`./can.ts`) answers. */
import {
  PERMISSIONS,
  ROLES,
  type Reach,
  type Role,
  type Scope,
} from "./permissions.ts";

/** The columns, and the roles whose grants add up in each: a team lead holds
 * Member's too. */
const COLUMNS: readonly { title: string; roles: readonly Role["id"][] }[] = [
  { title: "Admin", roles: ["admin"] },
  { title: "Team lead", roles: ["member", "lead"] },
  { title: "Member", roles: ["member"] },
];

export const ROLES_TABLE_COLUMNS: readonly string[] = [
  "Job",
  ...COLUMNS.map((column) => column.title),
];

/** Widest first: with two grants of one permission the wider one is shown. */
const WIDEST: readonly Reach[] = [
  "everywhere",
  "self",
  "visible",
  "team-repos",
  "own-team",
];

function cell(reach: Reach | undefined, scope: Scope): string {
  switch (reach) {
    case undefined:
      return "no";
    case "everywhere":
      return scope === "repo" || scope === "team" ? "all" : "yes";
    case "self":
      return "yes";
    case "visible":
      return "accessible";
    case "team-repos":
      return "own team's repositories";
    case "own-team":
      return "own team";
  }
}

/** Each row: the job, then one cell per column after it. */
export function rolesTableRows(): string[][] {
  return PERMISSIONS.map(({ name, scope, label }) => [
    label,
    ...COLUMNS.map((column) => {
      const reaches = ROLES.filter((role) => column.roles.includes(role.id))
        .flatMap((role) => role.grants)
        .filter((grant) => grant.permission === name)
        .map((grant) => grant.reach);
      return cell(
        WIDEST.find((reach) => reaches.includes(reach)),
        scope,
      );
    }),
  ]);
}
