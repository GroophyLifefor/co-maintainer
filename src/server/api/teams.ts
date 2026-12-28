/** Teams (the enterprise `rbac` module): `POST /api/teams`,
 * `DELETE /api/teams/:id`, `POST` and `DELETE /api/teams/:id/repos`,
 * `POST /api/teams/:id/people` and `PATCH` and `DELETE` on one person.
 * `./../permit.ts` asks `teams.manage` before any of them runs, except adding
 * and removing a person, which asks `team.members` on the team: a Team lead
 * passes it, and may only add and remove Members. */
import {
  addTeam,
  addTeamPerson,
  addTeamRepo,
  findTeam,
  ownerOf,
  removeTeam,
  removeTeamPerson,
  removeTeamRepo,
  setTeamRole,
  type Team,
} from "../../../ee/rbac/teams.ts";
import { findUser } from "../../../ee/rbac/users.ts";
import { readBoundedJson } from "../../remote/server/body.ts";
import { audit } from "../../services/audit.ts";
import { listActiveRepos } from "../../store/repos.ts";
import { USERNAME } from "../auth.ts";
import { allows } from "../allows.ts";
import { errorResponse } from "../errors.ts";
import { REFUSAL } from "../permit.ts";

const NAME_MAX = 64;
const ROLE_WORDS = { lead: "Lead", member: "Member" } as const;

type Body = Record<string, unknown>;

/** What a Team lead is refused: anything about a Lead. */
const refused = () => errorResponse(403, "forbidden", REFUSAL);

const done = () => new Response(null, { status: 204 });
const invalid = (message: string) => errorResponse(400, "invalid", message);
const missing = (message: string) => errorResponse(404, "not_found", message);
const exists = (message: string) => errorResponse(409, "exists", message);

async function readBody(request: Request): Promise<Body | Response> {
  const parsed = await readBoundedJson(request, 4 * 1024);
  if (!parsed.ok) {
    return errorResponse(parsed.status, parsed.code, parsed.message);
  }
  return (parsed.value ?? {}) as Body;
}

const isRole = (role: unknown): role is keyof typeof ROLE_WORDS =>
  role === "lead" || role === "member";

/** The value as the server spells it, or undefined when nothing on the server
 * matches it. */
function onServer(kind: "one" | "org", value: string): string | undefined {
  const wanted = value.toLowerCase();
  const names = listActiveRepos().map((row) =>
    kind === "org" ? ownerOf(row.full_name) : row.full_name,
  );
  return names.find((name) => name.toLowerCase() === wanted);
}

/** How a team row is named in the audit log. */
const repoWords = (kind: string, value: string) =>
  kind === "org" ? `all repositories in ${value}` : value;

async function create(request: Request): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return invalid("Give the team a name.");
  if (name.length > NAME_MAX) {
    return invalid(`A team name has at most ${NAME_MAX} characters.`);
  }
  const id = addTeam(name);
  if (id === "exists") return exists("A team with that name exists already.");
  audit("team", "Created a team", { target: name });
  return Response.json({ id, name }, { status: 201 });
}

async function addRepo(request: Request, team: Team): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { kind, value } = body;
  if ((kind !== "one" && kind !== "org") || typeof value !== "string") {
    return invalid("Pick a repository or an organization.");
  }
  const found = onServer(kind, value);
  if (found === undefined) {
    return missing(
      kind === "org"
        ? "No repository of that organization is on this server."
        : "That repository is not on this server.",
    );
  }
  if (!addTeamRepo(team.id, kind, found)) {
    return exists("The team has it already.");
  }
  audit("team", "Added repositories to a team", {
    target: `${team.name}: ${repoWords(kind, found)}`,
  });
  return done();
}

async function removeRepo(request: Request, team: Team): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { kind, value } = body;
  if (typeof kind !== "string" || typeof value !== "string") {
    return invalid("Name the row to remove.");
  }
  if (!removeTeamRepo(team.id, kind, value)) {
    return missing("The team does not have it.");
  }
  audit("team", "Removed repositories from a team", {
    target: `${team.name}: ${repoWords(kind, value)}`,
  });
  return done();
}

async function addPerson(request: Request, team: Team): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { user, role } = body;
  if (!Number.isInteger(user) || !isRole(role)) {
    return invalid("Pick a user and a role.");
  }
  if (role !== "member" && !allows("teams.manage")) return refused();
  const listed = findUser(user as number);
  if (!listed) return missing("That user is not on this server.");
  if (!addTeamPerson(team.id, listed.id, role)) {
    return exists("That user is in the team already.");
  }
  audit("team", "Added a person to a team", {
    target: `${team.name}: ${personName(listed.githubLogin)} as ${ROLE_WORDS[role]}`,
  });
  return done();
}

const personName = (login: string | null) => (login ? `@${login}` : USERNAME);

async function changePerson(
  request: Request,
  team: Team,
  person: Team["people"][number],
): Promise<Response> {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { role } = body;
  if (!isRole(role)) return invalid("The role is lead or member.");
  if (role === person.role) return done();
  setTeamRole(team.id, person.user, role);
  audit("team", "Changed a person's team role", {
    target: `${team.name}: ${personName(person.login)}`,
    changes: [
      { setting: "Role", from: ROLE_WORDS[person.role], to: ROLE_WORDS[role] },
    ],
  });
  return done();
}

export async function handleTeamsRoute(
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const { method } = request;
  if (url.pathname === "/api/teams") {
    return method === "POST" ? await create(request) : undefined;
  }
  const match = /^\/api\/teams\/(\d+)(?:\/(repos|people)(?:\/(\d+))?)?$/.exec(
    url.pathname,
  );
  if (!match) return undefined;
  const [, id, part, userId] = match;
  const team = findTeam(Number(id));
  if (!team) return missing("That team is not on this server.");

  if (part === undefined) {
    if (method !== "DELETE") return undefined;
    removeTeam(team.id);
    audit("team", "Deleted a team", { target: team.name });
    return done();
  }
  if (part === "repos" && userId === undefined) {
    if (method === "POST") return await addRepo(request, team);
    if (method === "DELETE") return await removeRepo(request, team);
    return undefined;
  }
  if (part !== "people") return undefined;
  if (userId === undefined) {
    return method === "POST" ? await addPerson(request, team) : undefined;
  }
  const person = team.people.find((row) => row.user === Number(userId));
  if (!person) return missing("That user is not in the team.");
  if (method === "PATCH") return await changePerson(request, team, person);
  if (method !== "DELETE") return undefined;
  if (person.role !== "member" && !allows("teams.manage")) return refused();
  removeTeamPerson(team.id, person.user);
  audit("team", "Removed a person from a team", {
    target: `${team.name}: ${personName(person.login)}`,
  });
  return done();
}
