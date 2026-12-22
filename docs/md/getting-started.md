# Getting started

Install co-maintainer, connect your model key and GitHub, and run your first AI review of a pull request on your own machine or server in a few minutes.

## Overview

```mermaid
flowchart LR
  install[Install CLI] --> auth[gh auth login]
  auth --> probe[probe]
  probe --> init[init]
  init --> review[review]
  init --> sync["sync <br/>(to keep your context up to date)"]
```

## Install

You need Node 24+. Check with `node --version` before you install.

```sh
npm install -g co-maintainer
co-maintainer --version
```

## Review my changes now

You need the GitHub CLI and a model key (OpenRouter, OpenAI, Anthropic or OpenCode). `init` calls your model and costs tokens. `probe` does not call the AI, and prints what `init` will cost before you run it.

In a clone of the repository, replace `owner/repo` with your repository:

```sh
gh auth login
co-maintainer set --auth=gh
co-maintainer probe owner/repo
co-maintainer init owner/repo --include-codebase --include-pull-requests --max-pr-months=12 --max-commits=500
co-maintainer review
```

`probe` prints its own recommended `init` line for your repository. Use that one if it differs, and keep `--max-pr-months` on it.

## Ways to use it

| You want | Where it runs | Typical entry | Read |
| -------- | ------------- | ------------- | ---- |
| Try a PR or local branch quickly | Your machine | `review` or `review owner/repo 123` | [local-review](local-review.md) · [PR review](local-pr-review.md) |
| Team-wide PR reviews without everyone running the CLI | Your server + GitHub App | `set` App credentials, then `serve` | [serve](serve.md) |
| Operate repos, tokens, concurrency | Browser on the server | Dashboard after `serve` | [dashboard](dashboard.md) |
| Review a local diff without every developer running init/sync | Laptop + server | `set --remote-host` then `review --remote` | [remote-review](remote-review.md) |
| Refresh guides after main moves | Same place as `init` | `sync owner/repo` | [sync](sync.md) |
| Review pushes to `main` without PRs | Your server (`serve`), with the GitHub App or CI | Tick **Push** in the App's events, or add the CI workflow | [commit-watch-review](commit-watch-review.md) |

For a longer walk through the self-hosted setup, from the first command to the cost of `init`, read [Self-hosted AI code review for GitHub](https://co-maintainer.com/blog/self-hosted-ai-code-review.html).
