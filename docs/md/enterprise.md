# Enterprise

What the Enterprise edition adds to a self-hosted server today: the license, its states, the modules it opens, the record of changed Enterprise files, the audit log and the PostgreSQL store. Enterprise is in development.

## Load a license

A license is one file. It is checked against the public keys this build trusts, and kept in the server's own database, together with an install id. This build lists no public key yet, so every license file is refused as signed with an unknown key and the server runs as FOSS. One file is active at a time. A new valid file replaces it, and the file it replaced goes to a history. A file that does not verify is refused and the one in use stays.

```sh
co-maintainer set --license=customer.license
```

Run it on the server, and use it alone. In the dashboard, Settings has a License page with a form that loads the file. The command prints whether the license was loaded or replaced, its state and the modules it opens.

The license is checked once a day. Reviews never wait on it, and a clock set back does not give the time back: license time keeps its latest value.

The install id is made once and stays with the data, so moving the data moves the id. The License page shows it.

A file holds the license's kind, which is enterprise, trial or staging, the customer, the install id, the seats, the modules, and when it starts and ends. It holds no price and no payment plan. The signature is Ed25519, and a file made for a newer version than yours is refused with a message to upgrade.

## License states

Reviews run in every state. A state only says which Enterprise modules are open.

| State | When | Modules |
|---|---|---|
| FOSS | No license file. | Closed |
| Not usable | The file is not a license file, is for a newer version, is signed with a key this version does not know, has a signature that does not match, or is incomplete. | Closed |
| Not started | The file is valid and its start is still ahead. | Closed |
| Active | Between its start and its end. | Open as listed |
| Ended recently | Up to 2 days past the end. | Open |
| Ended | 3 to 6 days past the end. | Open |
| Needs attention | 7 to 29 days past the end. | Open |
| Back on FOSS | 30 days or more past the end. Only a new license file undoes it. | Closed |

A trial has no days past the end: when it ends the server is on FOSS. A staging license makes reviews and shows them in the dashboard, but nothing is written to GitHub, in every state. A license for another installation still opens its modules and shows a note, so a rebuilt server is not locked out while it asks for a new file. If a file that read well can no longer be read, the last state that read well is shown with a note.

A banner on every page of the dashboard asks for a look in these cases:

- The file cannot be used.
- An Enterprise or trial license ends in 30 days or less. The banner turns amber at 7 days.
- A staging license is loaded.
- The license ended 3 days ago or more.

A server with no license shows no banner.

## A license that gives less

A file that gives less than the one in use is listed first and loads only after a second, deliberate step. These are the cases:

- Fewer modules.
- Fewer seats.
- An earlier end.
- Another installation than this one.
- A staging file over a real one.

On the License page, the list shows what the file would change and has a Load it anyway button. On the command line, the list is printed and nothing changes until you add `--confirm-license-change`.

```sh
co-maintainer set --license=customer.license --confirm-license-change
```

Each load is written to the audit log as Loaded a license or Replaced the license, with what it took away.

## Enterprise modules

A module registers only while the license state lists it. With no license, a file that cannot be used, a start still ahead or a license that fell back to FOSS, the list is empty. Nothing registers, and the core runs as if the module did not exist. The exception is `rbac` on a server that has users: there only admins sign in, as described in [When roles are off](#when-roles-are-off). A module name this version does not know is kept and ignored. A module that fails to open does not take the others down.

The audit log is the one module the server checks by name today. It is called `audit`.

## Users

**Settings → Users** is for admins and needs the `rbac` module. It lists who can sign in: name, sign-in method, linked GitHub account, role and teams, and when they were last seen. **Add user** takes a GitHub username and adds that account as a Member. Signing in with GitHub is open only to the accounts on this list.

The menu of a row has **Make admin**, **Remove admin**, **Unlink GitHub** and **Remove user**. A change applies on that user's next request, and **Remove user** also ends their sessions and deletes their GitHub tokens. The server always keeps at least one admin who can sign in: removing a user, removing admin or turning a sign-in method off is refused when no admin could sign in afterwards. Adding, removing, changing an admin and unlinking are written to the audit log.

If no admin can get in any more, run [`co-maintainer login-link`](serve.md#sign-in-to-the-dashboard) on the server. Using the link puts the password sign-in back on the list as an admin, and the audit log records it. Nothing else adds it back.

Users of the dashboard are not license seats.

## Teams

**Settings → Teams** needs the `rbac` module. It is for admins, and [team leads](#team-leads) open it for their own teams. A team decides which repositories its leads can change. The list shows each team with its repositories, the number of people and its leads, and **New team** asks for a name.

On a team's page, **Add** under **Repositories** takes **One repository** or **All repositories in an organization**. Only repositories and organizations on this server are offered. An organization row shows how many repositories it covers now, such as `All repositories in acme (12)`, and also covers each repository of that organization added to the server later. **Add** under **People** picks a user from **Users** as **Lead** or **Member**. **Remove** takes a row out of the team. **Delete team** removes the team: users and repositories stay, and only the rights its leads and members got from it go.

A repository and a person can be in several teams. Without a team nobody but an admin can change a repository. Every change applies on the next request and is written to the audit log.

### Team leads

A team lead also has **Settings → Teams**. The list shows only the teams they lead, without their repositories, and a team's page shows **People** only. **Add** picks a user from the Users list and adds them as **Member**. **Remove** takes a Member out of the team.

A lead cannot create a user, make anyone Lead or admin, or remove a Lead, themselves included. Repositories, **New team**, **Delete team** and other teams stay with admins, and the server refuses such a request with 403. Each add and remove is written to the audit log in the lead's name.

Adding a Member gives no new access to repositories: GitHub decides what a member sees.

## When roles are off

A server that had the `rbac` module can lose it: the license ends and its days past the end run out, or a license without the module is loaded. Then only admins sign in:

- The password sign-in, unless it is turned off in the settings, while the password user is an admin. A password user who was made a Member or removed from the list is refused like anyone else.
- With GitHub, the accounts of users who are admins.

Anyone else is told "Roles need an Enterprise license. Ask an admin.", and a session they already have ends on its next request. The License page in the settings tells admins that roles are off.

If no admin can get in, run [`co-maintainer login-link`](serve.md#sign-in-to-the-dashboard) on the server. It prints a link that signs in once and puts the password sign-in back on the list as an admin, so the password works again.

No user, team, team repository or linked account is deleted. When a license with the module is loaded again, everyone signs in with the same teams and roles. Reviews, Sync and webhooks go on as before.

## Your MCP token

**Settings → Account** also makes your own token for the
[co-maintainer MCP](mcp.md#your-own-token). Your coding agent then reads the
reviews of the repositories you see, and no others. If your GitHub link
expires, it reads public repositories only until you link again.

## Linked GitHub account

With the `rbac` module, every signed in user has **Settings → Account** and can link one GitHub account there with **Link GitHub account**. **Change** links another one and **Unlink** removes it. Signing in with GitHub links that account without a second step. One GitHub account can be linked to one user only. The link follows the account's numeric id, so a renamed login stays linked. Lists are not narrowed by the linked account yet.

Linking uses the GitHub App's user sign-in, so it needs the OAuth client ID and secret (see [`serve`: Sign in](serve.md#sign-in-to-the-dashboard)), even with GitHub sign-in turned off. The server keeps the access token and the refresh token encrypted in `app.db`, with a key in `token.key` beside it, and refreshes the access token before it expires. If GitHub refuses the refresh, because the access was revoked or the refresh token expired, the account counts as not linked and the page says to link again. Without `token.key`, for example after restoring `app.db` alone, every user links again.

## Changed Enterprise files

Each release carries a list of the SHA-256 of every file under `ee/`, in a file called `ee.manifest`. The list is signed with its own key, made in the build, not the license key. With a license loaded, the server compares the files on disk with the list. The License page and the audit log then name the files that changed, are missing or were added. Test files and the simulate helpers are not compared.

The note says that the license does not allow changing these files, and that reviews are not affected. It is a record, never a stop.

Nothing is shown with no license, with a license file that cannot be read, when the code runs from source without the list, or when the list does not verify. The audit log gets one entry for each set of differences, not one for every check.

## Audit log

Settings, Audit log shows who did what on this server, and when. Secrets are never shown. It is an Enterprise module, so it opens only while the license lists `audit`.

Each row has four columns:

- When: the time of the change.
- Who: the person, or the command line or the system for changes made there.
- What: the summary, the target when there is one, and the kind.
- Changes: each setting that changed, from its old value to its new one.

The kinds are Settings, Repository settings, Remote tokens, Repositories, Sign-ins, Reviews started, Dismissed failures, Updates and License.

Clearing knowledge is recorded under Repositories, from the dashboard and from `co-maintainer clear`. One repository's clear says Cleared the repository knowledge with the repository as target. Clearing every repository says Cleared the knowledge of N repositories. Both end with ", cache included" when the cache went too. A clear that was refused or failed is not recorded. The command line writes the row only when the server's database already exists on that machine.

Two filters narrow the list: one by kind and one by person. They apply as soon as you change them and live in the page address, so a filtered list can be shared. Show all clears them. The list shows 50 rows a page, with Previous and Next and the range, for example 1-50 of 120. A list with nothing in it says Nothing yet, or Nothing fits this filter when a filter is on.

While the module is closed, because there is no license or it ended, the page says so. Changes are still recorded and show again when a license that includes the audit log is loaded. Reviews are not affected.

## PostgreSQL

The Enterprise code includes a PostgreSQL store for the license data. It makes two tables if they are missing, `license_kv` and `license_log`. It loads them into memory when it opens, answers every read from there and sends each write to the database in order.

The `pg` driver is an optional peer. The free npm package never installs it and the Enterprise container image does. It is loaded only when needed, so a machine without it opens the free product normally. Where PostgreSQL is used without it, the message says to run `npm install pg` next to co-maintainer, or to use the Enterprise container image, which includes it.

An installation that drops back to FOSS can copy the license data from PostgreSQL into the same two tables of `app.db`, row for row. Run it with the server stopped. It is one transaction, and a database that already holds license data is refused, so nothing is overwritten and a failed run changes nothing.
