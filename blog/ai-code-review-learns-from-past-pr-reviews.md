---
title: AI code review that learns from past PR reviews
short_title: AI code review that learns from past PRs
description: How a reviewer can learn from the review comments your team already wrote: what it reads, the Markdown it writes, what it costs to try.
date: 2026-12-04
---

A reviewer can learn from your past pull request reviews in one of three ways: you correct it in comment threads, it watches how people react to its comments, or it reads the review history you already have. The third needs no training period. The history is sitting in your merged pull requests.

co-maintainer, an open source (MIT) reviewer that runs on your machine or server with your own model key, does the third. This post covers what it reads, what it writes down, and how to see whether it learned anything useful before you pay for a full run.

### What it reads

`co-maintainer init owner/repo` reads the code on the default branch, merged pull requests, and the review comments on them. `--max-pr-months=N` limits how far back it goes. `--only-request-changed-pr` keeps only pull requests that had a `CHANGES_REQUESTED` review, which is a quick way to focus on what reviewers actually pushed back on. A smaller model extracts evidence, a stronger one writes the guides. You pick both.

### What it writes

Plain Markdown, stored next to your config and not inside your repository:

- `SKILL.md` and `CODEBASE.md`: how the repository is laid out and how changes are made.
- `PR_REVIEW_GUIDE.md`: a short checklist of findings that keep coming back. Each line ends with an id such as `[R12]`.
- `RULES.json`: the data behind those ids.

### Checking where a rule came from

A learned rule you cannot trace is a rule you cannot trust. `co-maintainer view owner/repo --sources` lists each rule with the pull requests behind it:

```
$ co-maintainer view owner/repo --sources
PR_REVIEW_DETAILED_GUIDE.md
  R4  When a feature is added or a public export changes, CHANGELOG.md must include a concise Unreleased entry describing the capability and the new name · consumers need to discover additions and understand compatibility
      #2, #15 · newest 2026-09
  R6  Every exported parser limit must have tests verifying the parser behavior it constrains · exported limits can otherwise drift from the values the parser accepts
      #11 · 1 PR
```

If you disagree with R4, open #2 and #15 and see the review that produced it. (Real output from a small test repository, shortened, repository name replaced with `owner/repo`.)

### Try it without spending tokens first

```sh
npm install -g co-maintainer
co-maintainer set --auth=gh --ai=openrouter --token=YOUR_KEY \
  --low-model=YOUR_LOW_MODEL_ID --high-model=YOUR_HIGH_MODEL_ID
co-maintainer probe owner/repo
```

`probe` only reads GitHub. It prints an estimate of what `init` will cost for your repository and the exact `init` line to run, including a PR window. The estimate is not a bill. After `init`, run `co-maintainer view owner/repo` and read what it wrote. `co-maintainer sync owner/repo` picks up newly merged pull requests later and reuses unchanged evidence from cache. Every run ends with a line like `Done in 21.0s · 3,125 in, 1,308 out tokens · $0.0016`.

### Limits

- The review guides need at least three review findings in the history. With fewer, only `SKILL.md` and `CODEBASE.md` are written and `init` says: `PR_REVIEW_GUIDE.md skipped: found 1 review signals, needs at least 3`.
- It learns from reviews that already happened, not from a thumbs-down after install.
- `init` and `sync` call a model, so there is no offline mode.
- GitHub only.
- A history of mostly "LGTM" gives a short guide.
- We have not run other tools side by side.

Next: [self-hosted setup](https://co-maintainer.com/blog/self-hosted-ai-code-review.html), [getting started](https://co-maintainer.com/docs/getting-started.html), [init](https://co-maintainer.com/docs/init.html), [view](https://co-maintainer.com/docs/view.html).
