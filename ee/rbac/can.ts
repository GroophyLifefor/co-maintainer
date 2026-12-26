/** The one permission check. Every caller asks the same question,
 * `can(user, permission, repo?, team?)`, and the answer comes only from the
 * role table in `./permissions.ts` and the team rows. */
import { ROLES, scopeOf, type Permission, type Reach } from "./permissions.ts";

export type RbacUser = { id: number; isAdmin: boolean };

export type TeamRepo = { team: number; kind: "one" | "org"; value: string };

export type TeamSource = {
  team: number;
  /** Only "user" for now: `value` is the user's id as text. */
  kind: "user";
  value: string;
  role: "lead" | "member";
};

export type RbacModel = {
  teamRepos: readonly TeamRepo[];
  teamSources: readonly TeamSource[];
};

/** Whether the user can see a repository ("owner/name"). Until GitHub is
 * asked, the caller passes its own answer. */
export type Sees = (user: RbacUser, repo: string) => boolean | Promise<boolean>;

export type Can = (
  user: RbacUser,
  permission: Permission,
  repo?: string,
  team?: number,
) => Promise<boolean>;

const ADMIN = ROLES.find((role) => role.id === "admin")!;
const MEMBER = ROLES.find((role) => role.id === "member")!;
const LEAD = ROLES.find((role) => role.id === "lead")!;

function covers(row: TeamRepo, repo: string): boolean {
  const name = repo.toLowerCase();
  const value = row.value.toLowerCase();
  if (row.kind === "one") return name === value;
  return name.slice(0, name.indexOf("/")) === value;
}

/** The teams the user leads. */
function ledTeams(model: RbacModel, user: RbacUser): Set<number> {
  const id = String(user.id);
  return new Set(
    model.teamSources
      .filter(
        (source) =>
          source.kind === "user" &&
          source.value === id &&
          source.role === "lead",
      )
      .map((source) => source.team),
  );
}

/** Whether the repository belongs to a team the user leads. */
export function leadsRepo(
  model: RbacModel,
  user: RbacUser,
  repo: string,
): boolean {
  const led = ledTeams(model, user);
  return model.teamRepos.some((row) => led.has(row.team) && covers(row, repo));
}

export function createCan(model: RbacModel, sees: Sees): Can {
  return async (user, permission, repo, team) => {
    const scope = scopeOf(permission);
    if (scope === undefined) return false;
    if (user.isAdmin) {
      return ADMIN.grants.some((grant) => grant.permission === permission);
    }
    if (scope === "repo" && repo === undefined) return false;
    if (scope === "team" && team === undefined) return false;

    const reaches: Reach[] = MEMBER.grants
      .filter((grant) => grant.permission === permission)
      .map((grant) => grant.reach);
    const led = ledTeams(model, user);
    if (led.size > 0) {
      for (const grant of LEAD.grants) {
        if (grant.permission === permission) reaches.push(grant.reach);
      }
    }
    const held = reaches.some((reach) => {
      switch (reach) {
        case "everywhere":
        case "self":
          return true;
        case "visible":
          return repo !== undefined;
        case "own-team":
          return team !== undefined && led.has(team);
        case "team-repos":
          return (
            repo !== undefined &&
            model.teamRepos.some(
              (row) => led.has(row.team) && covers(row, repo),
            )
          );
      }
    });
    if (!held) return false;
    // A repository permission also needs the user to see the repository.
    if (scope === "repo") return await sees(user, repo!);
    return true;
  };
}
