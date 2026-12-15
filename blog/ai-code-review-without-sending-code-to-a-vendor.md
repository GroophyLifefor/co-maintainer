---
title: AI code review without sending code to a vendor
short_title: AI code review without a vendor
description: Can AI review your pull requests without your code going to a review vendor? Yes, if the reviewer runs on your machine. Here is what still leaves it.
date: 2026-12-10
---

AI code review can run without your code going to a review vendor if the reviewer itself runs on your machine or server. co-maintainer works that way: it reads the pull request from GitHub, where the code already is, and sends review content to the one model provider you configured. It has no telemetry and no call home. You can also point it at a model on your own hardware, and then the model call stays on your network too.

## What leaves your machine

| Step                     | Goes to             | What                                                    |
| ------------------------ | ------------------- | ------------------------------------------------------- |
| `probe`, `init`, `sync`  | GitHub API          | Repository reads                                        |
| `init`, `sync`, `review` | Your model provider | Prompts: sampled code, pull request text, diffs, guides |
| Review by the GitHub App | GitHub              | The review comment, check run and inline comments       |

A review sends the diff, the review guides, the codebase conventions, the pull request title and body and any existing review comments. Your API keys, your `config.json` and your GitHub credentials are never part of that content. The only thing your provider receives besides the content is its own key, to authenticate the call. The full list is on the [privacy page](https://co-maintainer.com/privacy.html).

Nothing goes to a co-maintainer server. The only other hosts it talks to are ones you set, your provider's price list when `probe` prices an estimate, and GitHub's release page if you ask for an update.

## Keep the model call local too

Any server that speaks OpenAI Chat Completions works as the provider, including Ollama, vLLM and LM Studio:

```sh
co-maintainer set --ai-preset=ollama \
  --low-model=<model> --high-model=<model>
```

Then the diff never leaves your network. The [providers page](https://co-maintainer.com/docs/providers.html) has the other presets and the details.

## What does not hold up

- With a hosted provider, that provider sees your diff. Check its retention terms. Choosing it means trusting it with exactly that.
- Secret masking works on known shapes: GitHub, GitLab, npm, Slack, Stripe, Google, AWS, OpenAI, Anthropic and OpenRouter keys, private keys, passwords in URLs and JWT signatures. A secret in another shape is sent as it is.
- Local models are slower. We ran Ollama 0.40 with `qwen3:4b` on a CPU-only server: the knowledge sync finished, but a review of a small pull request did not, because it took longer than the default 15 minutes a request may wait. On a CPU, raise `--ai-timeout-minutes` or use a smaller context and a faster model.
- Ollama's default context is small and cuts long input without a warning. Raise it with `OLLAMA_CONTEXT_LENGTH`.

If you want the reviews posted by an App that you own and paid for with your own key, see [GitHub App AI review with your own API key](https://co-maintainer.com/blog/github-app-ai-review-own-api-key.html). Setup steps are in the [getting started guide](https://co-maintainer.com/docs/getting-started.html?utm_source=blog&utm_medium=post&utm_campaign=no-vendor).
