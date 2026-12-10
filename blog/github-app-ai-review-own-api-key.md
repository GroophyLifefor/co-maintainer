---
title: GitHub App AI review with your own API key
short_title: AI review with your own API key
description: Want a GitHub App that reviews pull requests with your own model key? Create the App from the co-maintainer dashboard and pay the provider directly.
date: 2026-12-10
---

To get AI reviews on GitHub pull requests with your own API key, run co-maintainer's `serve`, let the dashboard create a GitHub App that belongs to you, and save your key from OpenRouter, OpenAI, Anthropic or OpenCode on that server. The App posts the reviews. The model bill goes from your provider account to you, and there is no co-maintainer plan in between. co-maintainer is open source (MIT).

## What you end up with

- A GitHub App you own, installed only on the repositories you pick. Its name defaults to `co-maintainer-<host>`.
- One `serve` process that receives the App's webhooks, runs each review and shows a dashboard.
- Your model key in `config.json` in your config directory, as plain text with `chmod 0600` where the system supports it. No other service holds it.

## Set it up

```sh
npm install -g co-maintainer
co-maintainer set --ai=openrouter --ai-key=... \
  --low-model=<model> --high-model=<model>
co-maintainer serve --port=5000
```

Swap `openrouter` for `openai`, `anthropic`, `opencode-zen` or `opencode-go` if that is where your key is. `set` checks the key and the model with the provider before it saves them and refuses a bad one. For OpenCode the check covers the model only.

Then open the dashboard and set a public webhook address under Settings, GitHub. Press Create GitHub App. GitHub shows the permissions and asks you to confirm, and `serve` writes the App ID, private key and webhook secret into `config.json`. Creating the App does not install it, so install it on your organization or account in GitHub and choose the repositories. The [GitHub App guide](https://co-maintainer.com/docs/github-app.html) lists every permission and why it is asked for. It requests no `administration`, `actions` or `packages` access.

After that, add the repository in the dashboard with Add and start init, which learns the repository, and turn on auto-review in its Settings. A review then starts when a pull request opens or changes.

## What the key pays for

Only calls to the provider you chose are billed: `init` builds the knowledge from your repository, [`sync`](https://co-maintainer.com/docs/sync.html) updates it, and each review uses the model. [`probe`](https://co-maintainer.com/docs/probe.html) calls no model and prints what `init` will cost before you spend anything. The [cost page](https://co-maintainer.com/docs/cost.html) explains how a review is priced. When a provider publishes no price list the dashboard shows the cost as unknown, never as `$0.00`.

## Limits

- The webhook address must be reachable from GitHub. The dashboard refuses to create the App until it looks reachable.
- You run the server. That means updates, backups of `app.db` and a machine that stays on. Linux is the recommended platform.
- The key sits in a file on that server in plain text, so keep the host and its backups private.
- Your provider still receives the diff and the pull request text. If that is the part you want to avoid, read [AI code review without sending code to a vendor](https://co-maintainer.com/blog/ai-code-review-without-sending-code-to-a-vendor.html).

For the server side in more detail, see [self-hosted AI code review for GitHub](https://co-maintainer.com/blog/self-hosted-ai-code-review.html). Every step with its flags is in the [getting started guide](https://co-maintainer.com/docs/getting-started.html?utm_source=blog&utm_medium=post&utm_campaign=github-app-own-key).
