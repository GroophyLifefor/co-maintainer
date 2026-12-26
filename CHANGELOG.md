# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.64] - 2026-12-25

### Changed

- **The remote handshake checks the token before it reads the body.** A missing or wrong token gets 401 without the body being read, and a handshake body over 16 KB gets 413 `payload_too_large`. The other remote endpoints keep their limits.

- **A pull request with files the model never saw is not approved.** When a file was dropped by the diff budget, or GitHub sent no diff for it (a binary or a very large file), the GitHub App posts a comment instead of an approval, or requests changes as before. The check run ends neutral as `Review incomplete`. Closing the last blocking finding of such a review does not approve it either.
- **The dashboard stylesheet no longer carries rules that style nothing.** Old rules that no page draws any more are deleted. Every page looks the same.
- **The review prompt texts live in their own module.** The system prompt rules and guidance moved from `src/pr/reviewer.ts` to `src/pr/review_prompt.ts`. What is sent to the model is unchanged.
- **The text of a review is built in its own module.** Comment bodies, the review summary and the failure note moved from `src/services/review.ts` to `src/services/review_text.ts`. What gets posted is unchanged.
- **Each command's help lives in its own file.** The command registry's flag groups moved to `src/cli/commands/registry/flags.ts` and every command's spec to its own file in that folder. `src/cli/commands/registry.ts` keeps the types, the command order and the lookups. Help, accepted flags and the command reference are unchanged.
- **Storing the findings of a review round has its own module.** It moved from `src/services/review.ts` to `src/services/review_findings.ts`, with tests of its own. The findings that are stored are unchanged.
- **A benchmark judge can no longer grade its own review.** The core v3 and re-review benchmarks stop before any model call when `--judge-model` is also the low or high model the review uses. `--allow-same-judge` runs it anyway and marks the result as same-model judged. Every result file records the judge, low and high models, and the published core v3 runs are marked as same-model judged.
- **A pull request read from GitHub has one type.** Every read of a single pull request goes through `getPull()` in `src/github/pull.ts`, which returns a typed `GitHubPull`, so the code no longer casts each field it reads. The request and the values read are unchanged.

### Added

- **The server deletes old data every day.** `serve` removes expired sessions, webhook delivery records older than 30 days and the log lines of jobs that finished more than 90 days ago, once at start and then every 24 hours, and logs how many rows it removed. Jobs, reviews and findings are kept.
- **Move from serverless CI to a server without starting over.** `co-maintainer import-state owner/repo` reads the `co-maintainer-state` branch and writes its rules, review guides and finding state into the server's store. `init` is not run again, and the first server review of a pull request keeps what was still open and what was closed.
- **A finding's flowchart is drawn on the dashboard.** A Mermaid block that is a simple `flowchart` or `graph` shows as a diagram that follows the light and dark theme. The server draws it, with no Mermaid library and no request to another site. A block that uses anything more, such as `subgraph` or `style`, is shown as its source, as before.
- **The dashboard's design audits see filled pages.** The sample panel they run on now has data for every listed page, and a page that shows an empty state instead fails the run.
- **Serverless CI learns your repository and remembers its findings.** A `workflow_dispatch` run with `command: init` writes the rules and review guides to the `co-maintainer-state` branch. Each review saves the findings of its pull request there, and the next one labels them new, still open or closed in the job summary. The review job now needs `contents: write`.
- **`init --exclude-pr` leaves pull requests out of the guides.** `--exclude-pr=12,40` keeps those pull requests' discussion, reviews and diff out of the build, for that run only. Every `init` and `sync` now writes the pull requests it learned from to `LEARNED_PRS.json` beside the guides. The re-review benchmark builds its guides without the pull requests it scores against and stops before any model call when a guide learned from one.
- **Log lines can be written as JSON.** With `CM_LOG_FORMAT=json`, the server and the CLI write each progress log line as one JSON object with `time`, `phase` and `message`, so a log collector can read the fields. The default text format is unchanged, and so are job logs in the dashboard.
- **A coding agent can read your local reviews.** `co-maintainer mcp` is an MCP server over stdio with three read-only tools: `list_findings`, `get_finding` with the fix suggestion, and `get_repo_rules`. It answers from the reviews and guides on your computer and needs no server. No tool starts a review or changes a finding. See [co-maintainer MCP](https://docs.co-maintainer.com/docs/mcp.html).
- **The dashboard's layout is checked on every change to it.** A new design audit fails on content touching a card's edge, controls covering each other, a selected value that cannot be read, chart bars off their baseline and a sentence broken into fragments.
- **A server can let the co-maintainer MCP read its reviews.** It is off until you turn on **co-maintainer MCP access** under **Settings → Remote access**, and a remote token needs the new `mcp:read` permission, which existing tokens do not have. With both, three read endpoints serve the open findings of a pull request, one finding with its fix suggestion, and the repository rules and review settings.
- **The co-maintainer MCP reads your team's server when remote review is set up.** `co-maintainer mcp` reads through the server's read endpoints when a remote host and token are configured, the same ones `review --remote` uses, and reads the reviews on your computer otherwise. The three tools answer in the same shape from both. A refusal from the server, such as MCP access turned off or a token without `mcp:read`, comes back as the server's message, never as local data. `co-maintainer mcp --local` always reads this computer.
- **The GitHub Action can review without a server.** With `mode: serverless` the review runs on the runner with your own model key. It uses the rules in the `co-maintainer-state` branch when the repository has one. It is for FOSS on github.com, and GitHub Enterprise Server uses CI with a server.
- **Serverless CI reviews pull requests from forks.** A first workflow with no secrets saves the pull request's changes, and a second one with your model key reviews them without checking out or running anything of the fork. The findings arrive as a comment and check annotations. The CI docs have both workflows.
- **Enterprise: the model behind users, teams and roles.** A license with the `rbac` module opens it. Sixteen permissions and three fixed roles (Admin, Member and Team lead) are kept as data, and one check answers what a user may do on the server, a team or a repository. A team lead can change only its team's repositories, and a team never hides a repository from view. On first activation the password sign-in and the GitHub account allowed to sign in become admins. There is no screen yet, and sign-in works as before. Without the module nothing changes.
- **Enterprise: users see only the repositories GitHub lets them see.** With the `rbac` module, a user who is not an admin sees the repositories their linked GitHub account can access, plus the public ones on the server, on the Repositories list, Findings, Activity, Usage and search. The list is read with the user's own token at sign-in and at least once an hour, and private repositories are hidden when it is more than an hour old and GitHub cannot be asked. Without the module nothing changes.
- **Enterprise: link a GitHub account.** With the `rbac` module, **Settings → Account** links one GitHub account to the signed in user, and signing in with GitHub links it too. The server keeps its tokens encrypted and refreshes them. Without the module nothing changes.
- **Enterprise: the server refuses what a user's role does not allow.** With the `rbac` module, every dashboard page and API route, every remote CLI endpoint and every MCP tool names the permission it needs. The server checks it before a signed in user's request runs. A remote token has no user behind it, so it works as before and only a user who may manage CLI access can create one. A repository the user cannot see answers 404 as if it did not exist, and a refused change answers 403 with "Your role does not allow this." Buttons and menu items that change something appear only for a user who may use them. Without the module nothing changes.
- **Enterprise: a Roles page shows who can do what.** With the `rbac` module, **Settings → Roles** lists what an Admin, a Team lead and a Member can do. The table is read only and is made from the same permission list the server checks. The new [Roles](https://docs.co-maintainer.com/docs/roles.html) docs page has the same table.
- **`npm run coverage` reports test coverage.** It runs the same test files as `npm test` and prints line, branch and function percentages, with no threshold. CI writes the totals to the job summary.

### Changed

- **The remote review server's refusals have tests of their own.** They cover the login lockout, syncing or canceling with another token, the own-key policy and the default-branch rule for a push, and the per-token limit on running reviews. The behaviour is unchanged.
- **The commit watch smoke test no longer fails at random.** It waits for the CI step to send its push before it makes the next commit in the same clone.
- **Help lists every flag a command accepts.** `probe`, `estimate`, `init`, `sync` and `review` now show the flags they took without listing them, under **Also accepted** or **Performance**, and each says what it does there, or that it has no effect. The same list decides which flags are accepted.
- **The downgrade check also goes back to the previous release.** `npm run downgrade:check` runs from 0.4.13 and from the newest release below the current version. When the upgrade runs no `app.db` migration, it checks that no backup was taken and starts the old release on the upgraded data.

### Fixed

- **The health check fails when the database cannot be read.** `GET /api/health` answered 200 with `ok: true` even then, so the Docker health check stayed green. It now answers 503 with `ok: false` and the reason `database unavailable`.
