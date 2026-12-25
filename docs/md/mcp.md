# co-maintainer MCP

The co-maintainer MCP gives a coding agent read access to what co-maintainer
knows about a repository: the open findings of a pull request, one finding with
its fix suggestion, and the repository rules and review settings. It changes
nothing.

## Server

A server that runs [`serve`](serve.md) answers these reads only when both of
the following are true. Both are off until you turn them on.

1. On the [dashboard](dashboard.md), open **Settings → Remote access**, turn on
   **co-maintainer MCP access** and save.
2. On the same page, create a remote token and check **Grant `mcp:read`**.

A token without `mcp:read` is refused with `403`. That includes every token
created before this permission existed and every new token you create without
the box checked. To give an existing user the permission, create a new token.

While **co-maintainer MCP access** is off, every read is refused with `403` and
the message `co-maintainer MCP is turned off on this server.`

A token with `mcp:read` can read **every active repository** of the server, and
it can still run [remote reviews](remote-review.md). Delete one that leaks.

### Read endpoints

Send the token as `Authorization: Bearer cmr_…`.

| Request                                             | Returns                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| `GET /api/remote/mcp/findings?repo=owner/name&pr=N` | The open findings of the newest posted review of the pull request |
| `GET /api/remote/mcp/findings/ID?repo=owner/name`   | One finding: its text, location, fix suggestion and references    |
| `GET /api/remote/mcp/rules?repo=owner/name`         | The repository rules and its review settings                      |

Only findings of pull request reviews are served. Findings of a remote review
of a local diff are not.
