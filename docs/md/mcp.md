# co-maintainer MCP

The co-maintainer MCP gives a coding agent read access to what co-maintainer
knows about a repository: the open findings of a review, one finding with its
fix suggestion, and the repository rules and review settings. It changes
nothing.

## Where it reads from

`co-maintainer mcp` is an MCP server over stdio. It picks its source once, when
it starts:

| Setup                                                                                                                                                                                                    | Source                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| A server is set up for [remote review](remote-review.md): both a remote host and a remote token, from `co-maintainer set --remote-host=... --remote-token=...` or `CM_REMOTE_HOST` and `CM_REMOTE_TOKEN` | The team's reviews on that [server](#server), through its read endpoints |
| No server is set up                                                                                                                                                                                      | The reviews and guides on your computer                                  |
| `co-maintainer mcp --local`                                                                                                                                                                              | The reviews and guides on your computer, even when a server is set up    |

The tools, their arguments and the fields of their answers are the same for
both sources. A server can send more fields, such as the review round or its
own review settings, and the MCP leaves them out. The review settings are
`reviewBlocking`, `reviewEvent` and the repository's `reviewSystemPrompt`
(`null` when it has none). `get_finding` answers open findings only: a closed
or unknown finding is an error on both sources.

When the server refuses a read, for example because **co-maintainer MCP access**
is off or the token has no `mcp:read`, the tool returns the server's message as
an error. It never answers from your computer in its place. Run
`co-maintainer mcp --local` to read your own reviews instead.

The server keeps reviews of pull requests only, so on the server source a call
with `branch` is refused. Use `--local` for reviews of local changes.

## Local reviews

From your computer, the MCP needs no server, no AI key and no GitHub access.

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
Add `--local` to the arguments to keep it on your computer.

### Tools

| Tool                        | Returns                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `list_findings(repo, pr)`   | The open findings of the last [review](local-pr-review.md) of the pull request: id, severity, title, file and lines |
| `get_finding(repo, pr, id)` | One open finding: its text, location, fix suggestion (when it has one) and references                               |
| `get_repo_rules(repo)`      | The repository rules from its guides, and the review settings                                                       |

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

### Your own token

With the [`rbac` module](enterprise.md) of co-maintainer Enterprise, every user
can make a token of their own on **Settings → Account** with **New token**. It
is shown once. A user has one token at a time: **New token** replaces it,
**Revoke** removes it, and removing the user removes it too.

The token only reads, and reads the repositories its user sees on the dashboard.
Another repository answers `404`, the same as one that is not on the server. It
cannot start reviews. **co-maintainer MCP access** has to be on here too.

On the computer with your coding agent, save it with
`co-maintainer set --remote-host=https://review.example.com --remote-token=cmu_…`.

## Read endpoints

Send the token as `Authorization: Bearer cmr_…`, or your own `cmu_…` token.

| Request                                             | Returns                                                                                        |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /api/remote/mcp/findings?repo=owner/name&pr=N` | The open findings of the newest posted review of the pull request                              |
| `GET /api/remote/mcp/findings/ID?repo=owner/name`   | One open finding: its text, location, fix suggestion and references. A closed finding is `404` |
| `GET /api/remote/mcp/rules?repo=owner/name`         | The repository rules and its review settings, with its review system prompt                    |

Only findings of pull request reviews are served. Findings of a remote review
of a local diff are not.
