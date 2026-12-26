# co-maintainer MCP

The co-maintainer MCP gives a coding agent read access to what co-maintainer
knows about a repository: the open findings of a review, one finding with its
fix suggestion, and the repository rules and review settings. It changes
nothing.

## Local reviews

`co-maintainer mcp` is an MCP server over stdio. It answers from the reviews
and guides on your computer, so it needs no server, no AI key and no GitHub
access.

Add it to your agent's MCP config:

```json
{
  "mcpServers": {
    "co-maintainer": {
      "command": "co-maintainer",
      "args": ["mcp"]
    }
  }
}
```

In Claude Code, the same is `claude mcp add co-maintainer -- co-maintainer mcp`.

### Tools

| Tool | Returns |
| ---- | ------- |
| `list_findings(repo, pr)` | The open findings of the last [review](local-pr-review.md) of the pull request: id, severity, title, file and lines |
| `get_finding(repo, pr, id)` | One finding: its text, location, fix suggestion (when it has one) and references |
| `get_repo_rules(repo)` | The repository rules from its guides, and the review settings |

`repo` is `owner/repo`. For a [review of local changes](local-review.md), which
has no pull request number, pass `branch` in place of `pr`. When two clones
hold a branch with the same name, the one reviewed last answers.

No tool starts a review, and none changes or closes a finding. Run
`co-maintainer review` to get new findings. A repository, pull request or
branch with no review on this computer is answered with an error that says so.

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

## Read endpoints

Send the token as `Authorization: Bearer cmr_…`.

| Request                                             | Returns                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| `GET /api/remote/mcp/findings?repo=owner/name&pr=N` | The open findings of the newest posted review of the pull request |
| `GET /api/remote/mcp/findings/ID?repo=owner/name`   | One finding: its text, location, fix suggestion and references    |
| `GET /api/remote/mcp/rules?repo=owner/name`         | The repository rules and its review settings                      |

Only findings of pull request reviews are served. Findings of a remote review
of a local diff are not.
