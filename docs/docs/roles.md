# Roles

Who can do what on a self-hosted server with the Enterprise `rbac` module: the three roles, teams, and what a member sees.

A server that never had the module has one sign-in, and it can do everything. A server that had it and lost it [lets only admins sign in](enterprise.md#when-roles-are-off) and keeps the users and teams. When the module is first active, the password sign-in and the GitHub account allowed to sign in become admins. When you later change the allowed GitHub account, in Settings or with `co-maintainer set --github-oauth-allowed-user=`, the new account becomes an admin too, so the dashboard always keeps one. The old account stays on the list. If the new account cannot be added, the setting is not changed and you get an error.

## The three roles

The roles are fixed. There is no custom role.

- **Admin**: a user marked as admin. An admin can do everything, on every repository and team.
- **Member**: every listed user, with or without a team. A member reads the repositories they can access.
- **Team lead**: the lead of a team, on top of Member. The extra rights hold only for that team and its repositories.

## Who can do what

<!-- roles:start -->
| Job | Admin | Team lead | Member |
| --- | --- | --- | --- |
| Manage the AI models and the API key | yes | no | no |
| Manage the license | yes | no | no |
| Manage users | yes | no | no |
| Manage teams | yes | no | no |
| Change server settings and extensions | yes | no | no |
| Add, remove and resume repositories | yes | no | no |
| Read the audit log | yes | no | no |
| Manage remote access tokens | yes | no | no |
| Manage co-maintainer MCP access | yes | no | no |
| Add and remove team members | all | own team | no |
| See a repository and its reviews | all | accessible | accessible |
| Change a repository's settings | all | own team's repositories | no |
| Sync a repository's review guides | all | own team's repositories | no |
| Clear a repository's knowledge | all | no | no |
| Start reviews and act on findings | all | own team's repositories | no |
| Manage their own account | yes | yes | yes |
<!-- roles:end -->

`all` is every repository or team, `accessible` is the repositories the user can access, `own team` is a team the user leads, and `own team's repositories` is the repositories of those teams that the user can access.

A team lead adds a [companion](companions.md#companion-pull-requests) only from the repositories added to this server that they can access. Ones an admin already listed stay. Reviews and Sync started by a team lead use the admin's model key. Actions on GitHub, such as Dismiss review and PR comment commands, follow GitHub permissions.

With the module, every signed in user has **Settings → Roles**, which shows the same table and changes nothing.

## Teams and org rows

A team has people and repositories. Each person in it is a member or a lead. A repository row names either one repository, `owner/name`, or an org, which covers every repository of that owner on the server.

A team never hides a repository. It only decides which repositories its leads can change. An admin manages teams on [Settings → Teams](enterprise.md#teams), and a team lead [adds and removes the Members](enterprise.md#team-leads) of their own team.

## What a member sees

GitHub decides it. A user sees a repository when their [linked GitHub account](enterprise.md#linked-github-account) can access it, whatever their teams are. A repository a user cannot see answers as if it did not exist.
