/** Who can sign in and who is an admin (the enterprise `rbac` module):
 * `POST /api/users`, `PATCH` and `DELETE /api/users/:id` and
 * `DELETE /api/users/:id/github`. `./../permit.ts` asks `users.manage` before
 * any of them runs. */
import {
  addUser,
  findUser,
  removeUser,
  setAdmin,
  type User,
} from "../../../ee/rbac/users.ts";
import { removeLink } from "../../../ee/rbac/github_link.ts";
import { githubAccountNamed } from "../../github/oauth.ts";
import { readBoundedJson } from "../../remote/server/body.ts";
import { readConfig } from "../../config.ts";
import { audit } from "../../services/audit.ts";
import { deleteSessionsOf } from "../../store/sessions.ts";
import { USERNAME } from "../auth.ts";
import { errorResponse } from "../errors.ts";

export const LAST_ADMIN = "At least one admin is needed.";
const UNKNOWN_NAME = "No GitHub user with that name.";

/** How a user is named in the audit log. The password sign-in is the user
 * without a GitHub account. */
const nameOf = (user: User): string =>
  user.githubLogin ? `@${user.githubLogin}` : USERNAME;

const lastAdmin = () => errorResponse(409, "last_admin", LAST_ADMIN);
const missing = () =>
  errorResponse(404, "not_found", "That user is not on this server.");
const done = () => new Response(null, { status: 204 });

async function add(request: Request): Promise<Response> {
  const parsed = await readBoundedJson(request, 4 * 1024);
  if (!parsed.ok) {
    return errorResponse(parsed.status, parsed.code, parsed.message);
  }
  const given = (parsed.value as { username?: unknown }).username;
  const name = String(given ?? "")
    .trim()
    .replace(/^@/, "");
  let account: Awaited<ReturnType<typeof githubAccountNamed>>;
  try {
    const config = readConfig();
    account = await githubAccountNamed(
      name,
      config.auth === "pat" ? config.githubPat : undefined,
    );
  } catch {
    return errorResponse(
      502,
      "github_unreachable",
      "Could not check the name on GitHub. Try again.",
    );
  }
  if (!account) return errorResponse(404, "unknown_user", UNKNOWN_NAME);
  // A session names its user by login, and this one is the password's.
  if (account.login.toLowerCase() === USERNAME) {
    return errorResponse(
      409,
      "reserved_name",
      "This account cannot be added. The password sign-in uses its name.",
    );
  }
  if (addUser(account) === "exists") {
    return errorResponse(409, "exists", "That user is already on the list.");
  }
  audit("user", "Added a user", { target: `@${account.login}` });
  return Response.json({ login: account.login }, { status: 201 });
}

async function changeAdmin(request: Request, user: User): Promise<Response> {
  const parsed = await readBoundedJson(request, 4 * 1024);
  if (!parsed.ok) {
    return errorResponse(parsed.status, parsed.code, parsed.message);
  }
  const { admin } = parsed.value as { admin?: unknown };
  if (typeof admin !== "boolean") {
    return errorResponse(400, "invalid", "admin must be true or false");
  }
  const result = setAdmin(user.id, admin);
  if (result === "missing") return missing();
  if (result === "last-admin") return lastAdmin();
  if (result === "changed") {
    audit(
      "user",
      admin ? "Made a user an admin" : "Removed admin from a user",
      {
        target: nameOf(user),
      },
    );
  }
  return done();
}

function remove(user: User): Response {
  const result = removeUser(user.id);
  if (result === "missing") return missing();
  if (result === "last-admin") return lastAdmin();
  deleteSessionsOf(user.githubLogin ?? USERNAME);
  audit("user", "Removed a user", { target: nameOf(user) });
  return done();
}

export async function handleUsersRoute(
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  if (url.pathname === "/api/users") {
    return request.method === "POST" ? await add(request) : undefined;
  }
  const match = /^\/api\/users\/(\d+)(\/github)?$/.exec(url.pathname);
  if (!match) return undefined;
  const user = findUser(Number(match[1]));
  if (!user) return missing();
  if (match[2]) {
    if (request.method !== "DELETE") return undefined;
    removeLink(user.id);
    audit("user", "Unlinked a user's GitHub account", { target: nameOf(user) });
    return done();
  }
  if (request.method === "PATCH") return await changeAdmin(request, user);
  if (request.method === "DELETE") return remove(user);
  return undefined;
}
