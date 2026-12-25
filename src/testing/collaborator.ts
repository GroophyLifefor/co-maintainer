/** The repository roles a fake GitHub can give a login. */
export type CollaboratorRole =
  | "admin"
  | "maintain"
  | "write"
  | "triage"
  | "read";

/** GitHub's collaborator permission answer: `permission` knows only the older
 * levels, so maintain reads as write and triage as read, and `role_name` is
 * the role itself. A login with no role set writes. */
export function collaboratorPermission(
  roles: ReadonlyMap<string, CollaboratorRole>,
  login: string,
): { permission: string; role_name: CollaboratorRole } {
  const role = roles.get(login) ?? "write";
  const permission =
    role === "maintain" ? "write" : role === "triage" ? "read" : role;
  return { permission, role_name: role };
}
