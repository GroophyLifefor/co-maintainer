---
title: Self-hosted AI code review for GitHub: what to run and what it costs
short_title: Self-hosted AI code review for GitHub
description: How do you run an AI pull request reviewer on your own server? Install co-maintainer, check the cost with probe, then run your first review.
date: 2026-12-02
---

To run an AI pull request reviewer on your own server, install co-maintainer, run `probe` to see the cost, then run `init` and your first review. The whole review runs on a machine you control. It reads your repository through GitHub and sends review content only to the model provider you picked. Some tools called "self-hosted" host the web app but still send your diffs to their servers, so this page is about the kind where your code goes nowhere except GitHub, where it already lives, and that model call. co-maintainer is an open source (MIT) reviewer for GitHub.

## What runs where

- The CLI runs on your laptop or server. It reads your repository through the GitHub CLI.
- Your model key stays in your config directory. The model calls go to the provider you chose: OpenRouter, OpenAI, Anthropic or OpenCode (Zen or Go).
- For team-wide automatic reviews, one `serve` process receives GitHub App webhooks, runs the review jobs and hosts a dashboard. It keeps one `app.db` and one config directory. Linux is the recommended platform.

Review content goes only to the model provider you chose. The CLI sends nothing to a co-maintainer server. Two optional things reach other hosts: the dashboard reads the public changelog from GitHub, and diagrams go to a PlantUML server only if you switch the diagram setting from its Mermaid default.

## Install and look before you spend

You need Node 24 or newer, the GitHub CLI and a model key.

```sh
npm install -g co-maintainer
gh auth login
co-maintainer set --auth=gh
co-maintainer probe owner/repo
```

[`probe`](https://co-maintainer.com/docs/probe.html) does not call a model. It reads the repository metadata and prints what `init` will cost, plus the `init` line it recommends for your repository. If that line differs from the one below, use the one `probe` printed.

## Learn the repository, then review

```sh
co-maintainer init owner/repo \
  --include-codebase \
  --include-pull-requests \
  --max-pr-months=12 --max-commits=500
co-maintainer review
```

[`init`](https://co-maintainer.com/docs/init.html) does call your model and costs tokens. It reads the code, merged pull requests and the review comments on them, and writes Markdown guides you can open and edit. `--max-pr-months` limits how far back it reads, so keep it on the command.

## Move it to a server

Once the CLI works on one machine, the team setup is: create a GitHub App (the dashboard can create it for you), run `co-maintainer serve --port=5000` ([serve guide](https://co-maintainer.com/docs/serve.html)), add repositories in the [dashboard](https://co-maintainer.com/docs/dashboard.html), and let webhooks start a review on each pull request. The [own API key walkthrough](https://co-maintainer.com/blog/github-app-ai-review-own-api-key.html) covers that setup step by step. Developers who do not want to run `init` themselves can use `review --remote` against the same server.

## Limits

- It reviews GitHub pull requests. GitLab is not covered by this setup.
- `init` is the one step that costs money, and the amount depends on how much history you allow.
- The review quality depends on the model you pick. You choose the model, and a cheap one will review differently from a strong one.

Every step with its flags is in the [getting started guide](https://co-maintainer.com/docs/getting-started.html?utm_source=blog&utm_medium=post&utm_campaign=self-hosted-install). To see how it learns from past reviews, read [AI code review that learns from past PRs](https://co-maintainer.com/blog/ai-code-review-learns-from-past-pr-reviews.html).
