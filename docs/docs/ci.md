# CI (GitHub Action)

Review every pull request from a workflow. The findings show up as annotations
on the changed files, a table lands in the job summary, and the step turns red
when a finding blocks. There are two ways to run it:

- [Serverless CI](#serverless-ci): the review runs on the GitHub runner with
  your model key.
- [CI with a server](#ci-with-a-server): the runner sends the diff to your
  `co-maintainer serve`.

## Serverless CI

Serverless CI is for FOSS repositories on github.com that do not want to run a
server, and it has no Enterprise features.

Add your AI provider key as a repository secret (**Settings**, **Secrets and
variables**, **Actions**) named `OPENROUTER_API_KEY`, then add this workflow as
`.github/workflows/co-maintainer.yml`:

```yaml
name: co-maintainer
on:
  pull_request:

permissions:
  # Write, to keep the findings in the co-maintainer-state branch.
  contents: write

# A new push to the pull request replaces the run still going for the last.
concurrency:
  group: co-maintainer-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    # One job of the repository writes the state branch at a time. The others
    # wait in line.
    concurrency:
      group: co-maintainer-state
      queue: max
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          mode: serverless
          model-key: ${{ secrets.OPENROUTER_API_KEY }}
          low-model: deepseek/deepseek-v4-flash-0731
          high-model: deepseek/deepseek-v4-flash-0731
```

`low-model` summarizes large files and `high-model` reviews. Neither has a
default, so pick the [models](providers.md) you want to pay for. Keep
`fetch-depth: 0`, the review compares the pull request with its base branch.

| Input | Required | Default | What it does |
| ----- | -------- | ------- | ------------ |
| `mode` | yes | `server` | `serverless` for this mode |
| `model-key` | yes | none | Your AI provider key. Pass it as a secret. An `openai-compatible` server may need none |
| `provider` | no | `openrouter` | `openrouter`, `openai`, `anthropic`, `opencode-zen`, `opencode-go` or `openai-compatible` |
| `low-model` | yes | none | The model that summarizes large files |
| `high-model` | yes | none | The model that reviews |
| `base-url` | no | empty | The address of an `openai-compatible` server |
| `command` | no | `review` | `prepare-fork` saves a fork pull request's changes, see [forks](#pull-requests-from-forks-serverless) |

`to-branch`, `version`, `node-version` and `review-timeout-minutes` work as in
[the inputs table](#inputs). The `remote-` inputs are not used.

### Teach it your repository

Add a second workflow as `.github/workflows/co-maintainer-init.yml`, then run
it from the **Actions** tab (**co-maintainer init**, **Run workflow**). Run it
again when you want the rules rebuilt from newer pull requests.

```yaml
name: co-maintainer init
on:
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: read
  issues: read

jobs:
  init:
    runs-on: ubuntu-latest
    concurrency:
      group: co-maintainer-state
      queue: max
    steps:
      - uses: actions/checkout@v4
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          mode: serverless
          command: init
          model-key: ${{ secrets.OPENROUTER_API_KEY }}
          low-model: deepseek/deepseek-v4-flash-0731
          high-model: deepseek/deepseek-v4-flash-0731
```

This runs [`init`](init.md) on the runner, with the workflow's own token (the
`github-token` input) to read the repository. The time limit of the job is the
only one: `review-timeout-minutes` does not apply.

### The state branch

What the review knows lives in the `co-maintainer-state` branch of your
repository. The branch always has one commit: every write replaces it.

| File | Written by | What it holds |
| ---- | ---------- | ------------- |
| `PR_REVIEW_GUIDE.md`, `PR_REVIEW_DETAILED_GUIDE.md` | `init` | The review guides. A repository with few review comments gets none |
| `RULES.json`, `INSTRUCTIONS.md` | `init` | The rules, and the ones taken from files such as `AGENTS.md` |
| `reviews/pr-<number>.json` | each review | The findings of the pull request and what became of them |

A review uses the guides in the branch, and the run log names the files it
read. Without guides it runs on the diff alone, and the job summary ends with:

```text
Run the co-maintainer init workflow to teach the review this repository.
```

From the second review of a pull request on, the job summary says what became
of each finding: `new`, `still open` (an earlier review had it too) or `closed`
(no longer found). After `init` rebuilds the guides, the next review starts
over and shows every finding as `new`.

The stored findings hold their title, text and location. A finding that is still
open also holds the lines of code it points at, and the text of any finding can
quote code. The diff is stored only as a hash of each changed file, and the
model's whole answer is not stored. Anyone who can read the repository can read
the branch, so when a finding is about a secret in the code, treat the secret as
copied there and replace it.

The `co-maintainer-state` concurrency group keeps two runs from writing at the
same time, and `queue: max` makes the others wait instead of being canceled. A
write that still finds the branch moved is tried once more on the new commit.
When the branch cannot be written, for example without `contents: write`, the
review is shown as usual and the job summary says why the state was not saved.

A fork review reads the guides through the GitHub API, but it does not label
findings or save their state: each one shows its findings as they are.

### Pull requests from forks (serverless)

GitHub gives a workflow started by a fork's pull request no secrets, so the
review workflow skips it. Two more workflows review forks, and your model key
never meets the fork's code:

1. The first runs on `pull_request` with no secrets. It saves the list of
   changed files and their diffs as a workflow artifact.
2. The second runs on `workflow_run`, after the first, with your key. It checks
   out nothing and runs nothing of the fork. It posts the findings as one
   comment on the pull request and as annotations of a check run named
   `co-maintainer review`.

Add both to the default branch, GitHub only starts a `workflow_run` workflow
from there. `.github/workflows/co-maintainer-fork-prepare.yml`:

```yaml
name: co-maintainer fork prepare
on:
  pull_request:

permissions:
  contents: read
  pull-requests: read

jobs:
  prepare:
    if: github.event.pull_request.head.repo.full_name != github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          mode: serverless
          command: prepare-fork
```

`.github/workflows/co-maintainer-fork-review.yml`:

```yaml
name: co-maintainer fork review
on:
  workflow_run:
    workflows: [co-maintainer fork prepare]
    types: [completed]

permissions:
  actions: read
  contents: read
  pull-requests: write
  checks: write

# A new push to the pull request replaces the review still going for the last.
concurrency:
  group: co-maintainer-fork-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}
  cancel-in-progress: true

jobs:
  review:
    if: >-
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.head_repository.full_name != github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          mode: serverless
          model-key: ${{ secrets.OPENROUTER_API_KEY }}
          low-model: deepseek/deepseek-v4-flash-0731
          high-model: deepseek/deepseek-v4-flash-0731
```

Do not add a checkout or any step that runs files of the pull request to the
second workflow: it holds your key and a token that can write.

The fork can edit the first workflow, so the second one does not trust what it
saved. It reviews the pull request only when its head is the commit the run
started for and the saved diffs are the ones GitHub lists for it. Otherwise the
run fails and says why. When a newer commit has arrived, the older run ends
without a review.

Every push to a fork's pull request is a review you pay for. **Settings**,
**Actions**, **General** can hold fork workflows until you approve them. A
review that reaches `review-timeout-minutes` fails its run and posts nothing on
the pull request. Forks of a private repository are not reviewed.


### What it does not do

- **Forks in one workflow.** The review workflow skips a fork's pull request:
  the step is green. Add the [two fork workflows](#pull-requests-from-forks-serverless).
- **Pushes.** Only pull requests are reviewed. On a `push` the step fails.
- **GitHub Enterprise Server.** The step stops before any review and sends you
  to [CI with a server](#ci-with-a-server).
- **Enterprise features.** No roles, SSO or audit log, and no license key is
  read.
- **Dashboard.** There is none: the job summary and the state branch are what
  is kept.

The step is red when a finding blocks, and also red, with the cause, when the
model answer cannot be read.

### Move to a server

This is the way from serverless CI to CI with a server, and so to
[Enterprise](enterprise.md). What the review learned comes with you, so you do
not run `init` again. On the server, run:

```bash
co-maintainer import-state owner/repo
```

It reads the `co-maintainer-state` branch through the GitHub API and writes the
rules, the guides and the findings of each reviewed pull request into the
server's store. The first server review of a pull request shows each finding
the branch had open as `still open` when the file it points at has not changed,
and judges it again when it has. Closed findings stay closed.

- The server reads GitHub through its GitHub App when the App is installed on
  the repository, and otherwise the way `init` does. `--auth` and
  `--github-pat` choose it yourself.
- The repository is added with automatic review off. Turn it on in the
  dashboard when the server should review.
- A pull request the server has already reviewed is left as it is, and so are
  guides the server built after the branch's.
- Without the branch the command stops with
  `No co-maintainer-state branch in owner/repo.`

## CI with a server

CI with a server is the way for Enterprise (roles, SSO, audit log) and for
GitHub Enterprise Server.

Run [remote review](remote-review.md) on every pull request from a workflow. The
findings show up as annotations on the changed files, a table lands in the job
summary, and the step turns red when a finding blocks.

The action needs a server that already runs `co-maintainer serve` with the
repository added, and a remote review token from its dashboard. It sends the
diff of the pull request to that server, the same way `review --remote` does
from a laptop.

### Set it up

1. On the dashboard open **Settings**, **Remote review tokens** and create a
   token for CI.
2. In the GitHub repository open **Settings**, **Secrets and variables**,
   **Actions**, and add two secrets. `CO_MAINTAINER_HOST` holds the URL of the
   server and `CO_MAINTAINER_REMOTE_TOKEN` holds the token. Do not name it
   `CO_MAINTAINER_TOKEN`: that name is the AI key variable of the CLI, and a
   local review step that read it would send the remote token to the AI
   provider.
3. Add a workflow:

```yaml
name: co-maintainer
on:
  pull_request:

permissions:
  contents: read

# A new push to the pull request replaces the run still going for the last.
concurrency:
  group: co-maintainer-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          remote-host: ${{ secrets.CO_MAINTAINER_HOST }}
          remote-token: ${{ secrets.CO_MAINTAINER_REMOTE_TOKEN }}
```

Without the `concurrency` block an older run still waiting is replaced on the
server too: it ends with a notice and exit code 0, never as a failure. A
pull request review fails with exit code 3 after `review-timeout-minutes`
(30 by default), because the review needs the job to answer it. A server
failure, such as the AI provider failing or a stopped review, is exit code 3
too, so a retry can tell it apart from a wrong workflow (exit code 2).

`fetch-depth: 0` gives the action the history it needs to find where the pull
request branched off. Without it the action fetches what is missing, which is
slower.

### Inputs

| Input | Required | Default | What it does |
| ----- | -------- | ------- | ------------ |
| `remote-host` | yes | none | URL of your server, for example `https://review.example.com` |
| `remote-token` | yes | none | The remote review token. Pass it as a secret |
| `remote-byok` | no | empty | Your own AI key, see [your own key](#your-own-ai-key) |
| `to-branch` | no | the pull request base branch | The branch the pull request merges into |
| `version` | no | the version at the action's own commit | The co-maintainer version to run |
| `node-version` | no | `24` | The Node.js version to run it with |
| `timeout-minutes` | no | `10` | On a push, how long to wait for the review, see [review pushes](#review-pushes-commit-watch) |
| `review-timeout-minutes` | no | `30` | On a pull request, how long the review may take before the step fails with exit code 3 |

Inputs are never removed or renamed within `v0`. A new input is only ever added,
with a default that keeps the old behavior.

### What you see

- **Annotations.** Each finding that is still open is an error when it blocks
  and a warning when it does not. They appear on the **Files changed** tab and
  in the run's annotation list. GitHub shows at most ten errors and ten
  warnings per step, so when there are more the action adds one notice that
  says how many were left out.
- **Job summary.** A table of every finding with its severity, state and
  location, the cost of the review, and how long it took, a push review
  included. An unknown cost reads `cost unknown` with the reason, never `$0`.
  The warnings the terminal would print, such as a stale guide or a Review tools
  MCP server that failed, follow as a list and as warning annotations, and a
  review that ran without the call graph says so.
- **Exit status.** The step fails when a finding that is still open blocks,
  the same rule as `review` on the command line. A finding a later round
  closed no longer counts.
- **Extensions.** A finding from an [extension](extensions.md) that has a
  location is annotated with its `[P2 · blocking] · extension: name` label, inside
  the same ten per level. The job summary lists every extension finding and adds
  each extension's Markdown. The summary is capped at 1 MiB, and when it would
  pass that, the longest Markdown is replaced with "Not added to the job summary
  because of the length limit." until it fits.

Nothing else goes to the step's output in this mode, so a finding can never
write a workflow command of its own. See [`review`](review.md) for the
`--output=github` option the action uses.

### Choose which pull requests get reviewed

The action reviews the diff it is given. The server's
[review policy](dashboard.md) decides which pull requests its GitHub App reviews,
and it does not apply here, because a remote review looks at a diff and not at a
pull request. Choose in the workflow instead:

```yaml
    # Skip drafts.
    if: github.event.pull_request.draft == false

    # Skip a bot.
    if: github.actor != 'dependabot[bot]'

    # Only pull requests a maintainer labeled.
    if: contains(github.event.pull_request.labels.*.name, 'needs-review')

    # Only people with a stake in the repository.
    if: contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.pull_request.author_association)
```

### Review pushes (commit watch)

The same action reviews a push when the workflow runs on `push`. It sends the
diff from the commit before the push to the commit after it. This is
[commit watch](commit-watch-review.md).

```yaml
name: co-maintainer commit watch
on:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          remote-host: ${{ secrets.CO_MAINTAINER_HOST }}
          remote-token: ${{ secrets.CO_MAINTAINER_REMOTE_TOKEN }}
```

On a push the step never fails because of a finding. Findings are warnings, and
after `timeout-minutes` the step ends green with a notice while the review
finishes on the server. It fails when the server cannot be reached, the token
is refused, or the repository is not initialized and no GitHub App could give
the commit a skipped check run. The action runs
`review --remote --range=<before>..<after>`, which you can run from any other
CI the same way.

### Pull requests from forks

GitHub does not give repository secrets to a workflow started by a pull request
from a fork. The action then sees an empty `remote-token`, stops, and the step
turns red with this message:

```text
remote-token is empty. Pull requests from forks do not receive repository
secrets, so this step cannot run for them.
```

That is on purpose. A quiet skip would look like a clean review. If you would
rather not see red on fork pull requests, skip the job for them:

```yaml
    if: github.event.pull_request.head.repo.full_name == github.repository
```

Do not switch the trigger to `pull_request_target` and check out the fork's code
to get around this. That runs untrusted code with your secrets.

### Pin a version

| You write | What runs | When it changes |
| --------- | --------- | --------------- |
| `@v0` | The newest stable release | On every stable release, on its own |
| `@v0.5.1` | That release | Never |
| A full commit SHA | That exact commit | Never |

The action runs the co-maintainer version that matches its own commit, so
pinning the action pins the tool too. Use `@v0.5.1` or a SHA when a workflow
must not change without a pull request. Beta releases are never reached through
`@v0`.

### Your own AI key

If the server allows it, pass your own key and the review is billed to you and
not to the server. See [remote review](remote-review.md) for the server side of
this.

```yaml
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          remote-host: ${{ secrets.CO_MAINTAINER_HOST }}
          remote-token: ${{ secrets.CO_MAINTAINER_REMOTE_TOKEN }}
          remote-byok: ${{ secrets.OPENROUTER_API_KEY }}
```

The key goes to the tool by environment variable, never on a command line, and
both the token and the key are masked in the log. The server answers with an
error and does not fall back to its own key when it does not accept yours.
This holds for a push review too: the key goes with the push, the review is
marked as billed to you, and a server that requires your key refuses a push
without one. A server older than 0.7.20 cannot take your key for a push, and
the run says so instead of letting the server pay.
Use an `https://` host. The key travels with the request.

### Environment variables

Outside the action the same settings can be given to the CLI by environment:
`CM_REMOTE_HOST`, `CM_REMOTE_TOKEN` and `CM_REMOTE_BYOK`. A flag wins over the
environment, and the environment wins over the saved config. An empty value
counts as not set.

### When it fails

| Message | Cause |
| ------- | ----- |
| `remote-token is empty` | The secret is missing, misspelled, or a fork pull request |
| `Could not fetch the base branch` | `to-branch` names a branch that does not exist on `origin` |
| `This server does not accept your own key` | The server's BYOK policy is `off` |
| `This server requires your own key` | The server's BYOK policy is `require`, add `remote-byok` |

More in [troubleshooting](troubleshooting.md).
