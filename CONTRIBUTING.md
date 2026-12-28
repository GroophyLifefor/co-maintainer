# Contributing

## Setup and troubleshooting

You need Node 24 or newer (CI uses Node 24) and git.

```sh
npm ci                  # install exactly what package-lock.json names
npm test                # all tests, under src/, ee/, scripts/ and benchmark/
npm run coverage        # the same tests, with a coverage table
npm run check           # TypeScript type check
npm run lint            # oxlint
npm run fmt             # format the tree, npm run fmt:check only checks
npm run punctuation     # the punctuation rule below
npm run docs:build      # regenerate docs/ from docs/md/ and the changelog
npm run assets:embed    # regenerate the dashboard's styles, script and icons
```

There is no build step for development: Node runs the TypeScript sources as
they are. `node main.ts <command>` is the CLI from your checkout.

Run one test file, or one test in it by name:

```sh
node --test src/util/cron.test.ts
node --test --test-name-pattern="cron" src/util/cron.test.ts
```

### Run the dashboard locally

`serve` uses the config and databases of your user account, so a checkout
could upgrade the database of an installed co-maintainer. Give it a throwaway
home instead (Linux and macOS):

```sh
dir=$(mktemp -d)
HOME="$dir" XDG_CONFIG_HOME="$dir/config" XDG_CACHE_HOME="$dir/cache" \
  node main.ts serve --port=5000
```

It prints the dashboard address and a generated password. A variable such as
`CM_CONFIG_PATH` or `CM_APP_DB` that is already set in your shell still wins,
so unset those first.

The dashboard serves generated files. After you edit
`src/server/pages/styles.css`, `client.js`, an icon or a file in `design/`, run
`npm run assets:embed`, restart `serve` and commit the generated files too.

### Common local failures

1. **`Cannot find package 'undici'`, or `oxlint: not found`.** `node_modules`
   is missing or out of date. Run `npm ci`. A new git worktree needs its own.
2. **`co-maintainer needs Node 24+`.** Your shell runs an older Node. Check
   `node --version` and switch to 24 or newer.
3. **`A test reached the real config directory`** (or `cache directory`). A
   test would have read or written your own files. Call `isolateTestFile()`
   from `src/testing/locations.ts` at the top of the test file.
4. **`port 5000 is already in use`.** Another program holds the port. Stop it
   or pick another `--port`.
5. **`A co-maintainer serve process (pid N) is using this data directory`.**
   A `serve` is already running on the same data. Stop it, or use the
   throwaway home above.

`npm run dashboard:smoke` also needs a browser: run
`npx playwright install chromium` once.

## Coverage

```sh
npm run coverage
```

It runs the same test files as `npm test` with Node's built-in test coverage
and prints a table. The last row, `all files`, gives the line, branch and
function percentages. Test files and `src/testing/` are not measured, and a
file that no test loads is not in the table at all.

There is no threshold: the command fails only when a test fails. CI runs it in
the `coverage` job and writes the `all files` row to the job summary.

## Architecture map

`main.ts` checks the Node version and hands the arguments to the CLI. `mod.ts`
is what the package exports. Everything else is under `src/` and `ee/`.

- **`src/cli/`**: the command line. `main.ts` dispatches, `args.ts` parses,
  `commands/` holds one file per larger command (`serve`, `review`, `set`, ...)
  and `commands/registry.ts` is the source of all help text.
- **`src/server/`**: what `serve` answers over HTTP. `app.ts` (`createApp`)
  routes, `webhook/` receives the GitHub App webhook and checks its signature,
  `api/` is the dashboard's JSON API and `pages/` renders the dashboard.
- **`src/services/`**: the work behind the server and the CLI. `webhook.ts`
  decides what a GitHub event queues, `review_gate.ts` says whether the
  policy lets a pull request be reviewed, `jobs.ts` is the job queue and worker
  loop, `review.ts` runs a review job and posts it, `setup.ts` is `init` and
  `remake`.
- **`src/review/`**: the core of the review pipeline. `engine.ts`
  (`runReviewEngine`) builds the prompt, runs the tool loop and the improvement
  passes. Blocking rules, carried findings and coverage are here too.
- **`src/pr/`**: the review of a pull request. `reviewer.ts`
  (`reviewPullRequest`) collects the change and calls the engine. The diff
  plan, the review tools and companion pull requests are here.
- **`src/local/`**: `co-maintainer review` in a checkout. `review_local.ts`
  (`runLocalReview`) reads the changes with git and reviews them.
- **`src/remote/`**: `review --remote`. `client.ts` and `push_client.ts` run on
  the user's machine, `server/routes.ts` receives them in `serve`, and
  `schema.ts` is the protocol between the two.
- **`src/extensions/`**: review extensions. `command.ts` is
  `co-maintainer extension`, `runner.ts` runs them for one review and the
  `render_*.ts` files print their results.
- **`src/ai/`**: the AI providers. `provider.ts` (`createAiProvider`) builds
  the provider for a run and wraps it with the punctuation rule and secret
  masking. Two paths do not go through it: the key check in
  `openai_compatible.ts` builds its own client for its test calls, and with
  `CM_FAKE_AI=1` the reviewer and some services use `FakeAiProvider`
  (`fake.ts`), unwrapped. Retries and pricing are here too.
- **`src/github/`**: GitHub. `client.ts` and `gh.ts` are the clients (HTTP and
  the `gh` command), `app.ts` is the GitHub App side.
- **`src/git/`**: a git helper shared by the review modes (the default branch).
- **`src/knowledge/`**: what co-maintainer learns about a repository: facts
  from past pull requests, the review guides and their rule ids.
- **`src/tools/`**: tools a review offers the model: codegraph, MCP servers and
  search in non-code files.
- **`src/store/`**: the SQLite databases. `app_db.ts` and `migrations.ts` hold
  `app.db`, `cache_db.ts` the cache, and the other files one table group each.
- **`src/util/`**: small helpers: files and processes (`runtime.ts`), logging,
  time, cost, redaction.
- **`src/testing/`**: test helpers, fakes of GitHub and the AI providers, and
  the simulation (`sim/`), whose entry point is `scripts/e2e_simulate.ts`.
- **`ee/`**: Enterprise code under its own license (`ee/LICENSE`). `license/`
  reads and checks licenses, `postgres/` is the PostgreSQL store and
  `simulate/` holds test doubles for it and for sign-in providers.

`src/config.ts` (config file and data directories), `src/types.ts` (shared
types) and `src/version.ts` sit next to the folders.

## Layer rules

The CLI is on top, and library code is below it.

| Code                                                   | May import                                                            |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| `main.ts`, `mod.ts`, `scripts/`, `benchmark/`, tests   | anything                                                              |
| `src/cli/`                                             | the other folders of `src/`, and `ee/license/`                        |
| Library code: the rest of `src/` except `src/testing/` | other library code, `ee/license/`, never `src/cli/` or `src/testing/` |
| `src/testing/`                                         | anything, and only tests, scripts and benchmarks use it               |
| `ee/`                                                  | only `ee/` and Node built-ins (`pg` only in `ee/postgres/load_pg.ts`) |

`scripts/ee_boundary.test.ts` enforces the `ee/` row.
`src/services/no_cli_imports.test.ts` enforces it for `src/services/`: no
non-test file there imports from `src/cli/`.

Library code does not import from the CLI. Some older files still do, mainly
for `CliError` (`src/cli/error.ts`), and for prompt, argument and review output
helpers. Do not add a new one: put what both sides need in a library folder.

`src/import_cycles.test.ts` fails on a new cycle of value imports in `src/`
(`import type` does not count). Break the cycle instead of listing it. The list
in the test holds the cycles that are left and only gets shorter.

## A feature brings its e2e:simulate checks

A pull request that adds or changes a feature also adds that feature's flow
and checks to `npm run e2e:simulate`, in the same pull request.

- **Deterministic checks** are what the feature must always do. A failing one
  fails the run.
- **Scores** are what moves with the AI's answer. They measure co-maintainer,
  not the model's writing, and are only reported.

The simulation lives in `src/testing/sim/`, the entry point is
`scripts/e2e_simulate.ts`. CI runs it with the fake AI. With a real AI it costs
money:

```sh
npm run e2e:simulate
npm run e2e:simulate -- --flow=init
npm run e2e:simulate -- --ai=openrouter --ai-key=... --low-model=... --high-model=... --output=<dir>
```

`--flow=<name>` runs one flow. Repeat it or comma separate names for more.
A live run is paid, so run only the flow you changed.

### Adding a flow

A flow is one file in `src/testing/sim/flows/` whose default export is a flow.
The registry loads every such file in name order, so a new flow needs no line
anywhere else. A helper file without a default flow is skipped. Flow names must
be unique. Each flow runs in its own sandbox with its own simulated GitHub, so
it never sees another flow's files. A slow flow that only measures can set
`onlyWhenNamed: true`: a run without `--flow` leaves it out, and its own test
keeps it in `npm test`.

```ts
import { finding } from "../fake_ai.ts";
import { check, defineFlow } from "../flow.ts";
import { INIT_AI } from "./init.ts";

export default defineFlow({
  name: "my-feature",
  description: "what the flow proves, in one sentence",
  ai: [
    ...INIT_AI,
    {
      job: "review_pull_request",
      reply: {
        findings: [finding({ path: "src/a.ts", line: 1, title: "Bug" })],
      },
    },
  ],
  steps: [
    {
      name: "init",
      async run(sim) {
        sim.repo("sim/sample");
        const { runInitOrRemake } = await import("../../../services/setup.ts");
        await runInitOrRemake(
          sim.options({ command: "init", repo: "sim/sample" }),
        );
      },
    },
    {
      name: "review on open",
      async run(sim) {
        await sim.server.start();
        const { updateRepoSettings } = await import("../../../store/repos.ts");
        updateRepoSettings("sim/sample", { auto_review: 1 });
        const pull = sim.github.openPull("sim/sample", {
          title: "Change add",
          files: { "src/a.ts": "export const a = 1;\n" },
        });
        await sim.server.deliver(
          "pull_request",
          sim.server.payloads.pullRequest(pull, "opened"),
        );
        await sim.server.runJobs();
      },
    },
  ],
  checks: (sim) => [
    check(
      "a review was posted",
      sim.github.writesTo(/\/reviews$/, "POST").length === 1,
    ),
  ],
});
```

Import the types with `import type { Sim, Step } from "../flow.ts"`. Import
product code inside a step with `await import(...)`, never at the top of the
file. The sandbox sets the environment first.

#### Steps

- Steps run in order. A step that throws fails, and the steps after it do not
  run. `expectError: true` makes a step pass only when it throws. What a step
  threw is in `sim.errors`, by step name.
- `sim.state` keeps a flow's own values from one step to the next.
- A step fails as timed out after 120 seconds. `timeoutMs` changes that.
- `--keep` keeps each flow's sandbox directory after the run.

#### GitHub

- `sim.repo(name, files)` creates a repository. `sim.world.checkout(name)`
  makes a working copy under the sandbox with an SSH `origin` the product reads
  as GitHub. No git process can reach a real host.
- `sim.github.openPull`, `push`, `forcePush`, `merge`, `close` and `reopen`
  drive a pull request. Each takes an `at` time (`daysAgo(700)`), and the
  commits are dated to match.
- `sim.github.comment`, `reviewComment`, `review` (with a verdict such as
  `CHANGES_REQUESTED`) and `editComment` are what people do. A bot passes
  `type: "Bot"`, and `openPull` takes `authorType: "Bot"`. Every one of them
  moves the pull request's `updated_at`, as GitHub does.
- `sim.github.writes` lists every write the product made, in order, with its
  path, body, status and actor. `sim.github.writesTo(/\/reviews$/, "POST")`
  filters it.

#### Server, CLI and remote

- `sim.server` is `serve` without a port: `start()`, `deliver()` a signed
  webhook built with `sim.server.payloads`, `runJobs()`, and `remoteToken()`
  for the remote server at `sim.server.remoteUrl`.
- `sim.cli(args, { cwd, env })` runs the CLI in this process, the way a
  terminal does: stderr holds the log lines and the run summary. It returns a
  record with the run's arguments, step, output and exit code, and its
  `github()`, `ai()`, `completions()`, `logs()` and `git()`. Every run is also
  in `sim.cliRuns`. `gh` calls reach the same simulated GitHub.
- `sim.world.useStepSummary()` points `GITHUB_STEP_SUMMARY` at a file in the
  sandbox for a flow that checks `--output=github`.

#### Fake AI and faults

- `ai` scripts the fake AI by job name or prompt text. Within one list the
  first matching rule wins. `sim.ai.use(...)` in a step puts its rules ahead
  of the flow's, so a later rule wins. A call no rule answers fails the run.
  A rule that answers nothing fails it too, unless it says `optional: true`.
- `sim.faults.add(...)` makes the next matching GitHub, AI or remote call fail
  with `"404"`, `"500"`, `"rate-limit"`, `"timeout"`, `"slow"` or any HTTP
  status such as `422`. After an AI rate limit the product's backoff wait is
  skipped, so the flow does not sit through it. A GitHub fault can carry
  `headers` (such as `retry-after`) and a `message`, and a GitHub
  `"rate-limit"` can reset `resetIn` seconds from now. A GitHub rate limit wait
  is never slept: the trace logs it as `GitHub rate limit wait <ms> ms`, and
  the `rate-limit` flow reads it. A GitHub `"hang"` never answers, with
  `landed: true` after GitHub applied the call, and
  `sim.server.crashDuringJob(sim.faults)` then `sim.server.restart()` kill
  `serve` on it and start it again, as the `restart` flow does.

#### Checks and a real model

With `--ai`, a real model answers and `sim.mode` is `"live"`. A deterministic
check must then hold whatever the model says: what the product sent, what it
wrote to GitHub, exit code 2 for a usage error, no secret leaked, a file
exists. A check that holds only for the scripted answers is written with
`scriptedCheck(sim, name, ok, detail, why)`. With the fake AI it is a plain
check. Live it is skipped, and the report says `live AI: <why>`. That covers
exact findings, counts, severities, states such as open or closed, exit codes
that follow from what was found, the text the model wrote, and the number of AI
calls, since a real model may retry or call a tool.

Split a check that mixes both: the half that holds for any answer stays a plain
`check` and keeps running live. A check that fails live for a reason that is
not the model's answer is a finding. Do not skip it. `npm test` runs every flow
and judges its checks as a live run would (`src/testing/sim/live_probe.ts`), so
the skips cannot drift: a new `scriptedCheck` changes `SKIPPED_LIVE` in
`src/testing/sim/flows/live_checks.test.ts`, on purpose.

#### Inherited checks and scores

Every flow gets these checks:

- no call left the simulation
- every GitHub call answered
- every AI call scripted
- no secret in the trace, logs, files or GitHub
- cost recorded for every AI call
- one system prompt per conversation
- every planned fault happened
- every AI rule answered

It also gets scores for AI calls, tokens, cost and tool rounds per job. A flow
turns an inherited check off with `skipInherited` and a reason, which the
report shows. A flow check with an inherited check's name is an error.

The secret check holds the GitHub token, the AI key, the webhook secret, the
App private key, minted installation tokens, remote tokens and the judge key.
`sim.world.addSecret(name, value, hosts)` adds another. It searches each one
as is, URL encoded and base64 encoded, in every file of the sandbox except
`config.json`, the simulated GitHub's own repositories, the database files and
git's object store, and also in both databases, the trace, what `sim.cli`
printed and everything posted to GitHub. A secret sent in a request header to
a host it does not belong to fails it too.

The cost check compares totals, not single calls: the tokens the provider
billed against the product's cost rows and its reviews table.

#### What each flow starts with

The world clears every environment variable the product reads, such as
`OPENROUTER_API_KEY`, `GH_TOKEN` and `GITHUB_STEP_SUMMARY`, sets `CI=1`, and
puts the shell's environment back after the flow. After each flow the runner
clears the product's BYOK keys and watch status cache and turns CLI prompts
back on. Each world has its own App installation id, so a cached
installation token never reaches another flow. Some product state stays in the
process and is safe only because its key is new in every world: remote
review sessions and finished results, the tool bridge and the job maps (keyed
by job id), clone locks and clones in progress (keyed by sandbox path). Two
more clear themselves or need care: GitHub's rate limit gate (`github/client.ts`)
lasts until the wait it started ends, and the dashboard's failed login count
(`server/auth.ts`) is kept per address, so a flow that tests sign-in should use
its own address.

#### Where the simulated GitHub differs

- No `Link` headers. The product pages until a short page.
- No ETag, no 304 and no rate-limit headers on a success.
- `since` on `commits` is ignored, and `search/issues` always finds nothing.
- `contents` on a directory answers as a file. Base64 content has no line
  breaks. A tree's `sha` is the commit's.
- A diff is withheld (no `patch`) above 3000 lines, a guess at GitHub's
  undocumented limit.
- `synchronize` payloads have no `before` and `after`.
- `sim.server.start()` does not start the remote watchdog, so a remote flow
  cannot test a client timeout.
- Reactions, labels and issues are kept, but only as far as the product uses
  them today.

## Site pages

The docs are built from `docs/md/` by `npm run docs:build`. The pages in
`SITE_PAGES` in `scripts/build_docs.ts` and the blog live on
co-maintainer.com, and their source is not in this repository. The build writes
a redirect at their old address, and at `docs/index.html`, which opens the
getting started page.

`HAND_PAGES` also feeds the sitemap of co-maintainer.com.

## Punctuation

Text a person reads follows one rule. It is a product rule, so it applies to
every file, not only to the text you think a user sees.

- No em dash and no en dash. Not in code comments, strings, docs, CSS or
  tests. A hyphen is fine.
- No semicolon in prose. A code comment is prose, so it carries none either.
  Code keeps its own semicolons, and so do inline code and fenced code blocks.

A comment that joins two thoughts with a semicolon or an em dash is rewritten
with a comma, a colon or a new sentence:

- Wrong: `// the cache is cold; it is rebuilt`
- Right: `// the cache is cold, so it is rebuilt`

`npm run punctuation` runs the check. CI runs it on every pull request and on
every push to main, and `npm test` runs it too. It fails with the file, the
line and what is wrong.

### A string that must keep a semicolon

Some strings are code, not sentences. A Cookie header, a CSS declaration or a
line of TypeScript written to disk by a test needs its semicolon, and removing
it would break the code. Put a note on the line above, with the reason:

```ts
// punctuation: code, the Cookie header joins its attributes with a semicolon
return flags.join("; ");
```

The note covers the statement, property or array element right below it. The
reason is required and must say why the semicolon is needed. A note without a
reason fails, and so does a note that covers no semicolon. A note never excuses
a dash.

### AI text

Every AI job gets the rule in its system prompt, so a model does not write the
marks the check rejects. `createAiProvider` wraps every provider with
`withCopyRule` (`src/ai/copy_rule.ts`), so a new job needs nothing extra. Do
not build a provider with `new` outside that factory. A test fails if you do.
