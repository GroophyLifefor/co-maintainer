// Pins the whole output of extractFacts for a source that reaches every source
// of facts: what is found, the text, the order and how repeated keys merge.
import assert from "node:assert/strict";
import { test } from "node:test";

import { testOptions } from "../testing/helpers.ts";
import { extractFacts } from "./facts.ts";
import type { PullRequest, Source } from "./types.ts";

const pullRequest = (merged: boolean): PullRequest => ({
  number: 1,
  title: "t",
  body: "Explains the purpose, the scope and how it was verified. ".repeat(2),
  state: "closed",
  merged,
  updatedAt: "2026-01-01T00:00:00Z",
  headSha: "sha",
  labels: ["bug"],
  additions: 1200,
  deletions: 1,
  comments: ["Please add a test. The changelog too."],
  reviewComments: [],
  reviews: ["Another test, and a changelog line."],
  changedFiles: ["src/app.ts", "gone.ts"],
  diff: "",
});

const workflow = `on:
  pull_request:
  push:
    branches:
      - main
jobs:
  build:
    runs-on: windows-latest
    steps:
      - run: cargo build --release
      - run: grep "version = " Cargo.toml
      - run: gh release create
`;

const source: Source = {
  repo: { full_name: "fixture/all", default_branch: "trunk" },
  tree: [
    "src/app.ts",
    "test/app.test.ts",
    "pnpm-lock.yaml",
    ".releaserc",
    ".github/workflows/ci.yml",
    ".github/workflows/nightly.yml",
  ],
  treeSha: {},
  files: {
    "package.json": '{"scripts":{"test":"node --test","build":"tsc"}}',
    "packages/a/package.json":
      '{"scripts":{"test":"node --test","lint":"oxlint","deploy":"sh d.sh"}}',
    "src/app.ts": "export function start() {}",
    "packages/b/package.json": "{ not json",
    "README.md": "# App\n\n## Usage\n\nStart it.\n\n## License\n\nMIT.\n",
    "CONTRIBUTING.md": "## Setup\n\nInstall first.\n",
    "Cargo.toml": 'name = "all"',
    "CHANGELOG.md": "# Changelog",
    ".github/PULL_REQUEST_TEMPLATE.md": "## What\n## Why\n",
    ".github/workflows/ci.yml": workflow,
    ".github/workflows/nightly.yml": workflow,
  },
  pullRequests: [pullRequest(true), pullRequest(false)],
  commits: [{ commit: { message: "fix: one\n\nbody" } }],
};

const expectedFacts = [
  "identity | 3 | Work in fixture/all on the `trunk` default branch. | repository metadata",
  "layout | 2 | Top-level directories include `src/`. | repository tree",
  "tests | 3 | Repository tests live under `test/`. | repository tree",
  "ship | 3 | CI workflows are defined in `.github/workflows/ci.yml`, `.github/workflows/nightly.yml`. | repository tree",
  "ship | 3 | The repository contains an explicit release workflow or release configuration. | release files",
  "tests | 2 | Use `pnpm test` for node --test. | package.json",
  "devloop | 2 | Use `pnpm build` for tsc. | package.json",
  "tests | 2 | Use `pnpm lint` for oxlint. | packages/a/package.json",
  "layout | 3 | `src/app.ts` contains `start`. Keep related changes in this module. | src/app.ts",
  "devloop | 3 | README Usage: Start it. | README.md",
  "devloop | 3 | README Setup: Install first. | CONTRIBUTING.md",
  "devloop | 4 | Follow repository contribution guidance in `CONTRIBUTING.md`. | CONTRIBUTING.md",
  "identity | 4 | This is a Rust Cargo project named `all`. | Cargo.toml",
  "tests | 3 | Run the Rust test suite with `cargo test`. | Cargo.toml",
  "ship | 3 | Release notes are maintained in `CHANGELOG.md`. | CHANGELOG.md",
  "title-body | 4 | Use the pull request template at `.github/PULL_REQUEST_TEMPLATE.md`. | .github/PULL_REQUEST_TEMPLATE.md",
  "title-body | 4 | The pull request template asks for: **What**, **Why**. | .github/PULL_REQUEST_TEMPLATE.md",
  "ship | 2 | Workflow `.github/workflows/ci.yml` defines jobs: `build`. | .github/workflows/ci.yml",
  "ship | 3 | Changes targeting pull requests run `.github/workflows/ci.yml`. | .github/workflows/ci.yml",
  "ship | 8 | The release workflow runs when `main` receives a push. | .github/workflows/ci.yml | .github/workflows/nightly.yml",
  "ship | 6 | Release builds run on `windows-latest`. | .github/workflows/ci.yml | .github/workflows/nightly.yml",
  "ship | 8 | The release pipeline builds the Rust binary with `cargo build --release`. | .github/workflows/ci.yml | .github/workflows/nightly.yml",
  "ship | 8 | Publishing uses `gh release create` with a generated version tag and `CHANGELOG.md` notes. | .github/workflows/ci.yml | .github/workflows/nightly.yml",
  "ship | 8 | The release tag is derived from the version in `Cargo.toml`. | .github/workflows/ci.yml | .github/workflows/nightly.yml",
  "ship | 2 | Workflow `.github/workflows/nightly.yml` defines jobs: `build`. | .github/workflows/nightly.yml",
  "ship | 3 | Changes targeting pull requests run `.github/workflows/nightly.yml`. | .github/workflows/nightly.yml",
  "process | 2 | 1/2 selected pull requests are merged. Keep work mergeable before requesting review. | pull request metadata",
  "labels | 2 | Common pull request labels are `bug` (2). | pull request labels",
  "title-body | 3 | Most selected pull requests contain a substantive description. Explain purpose, scope, and verification before requesting review. | pull request descriptions",
  "review-bar | 4 | Include or update tests when behavior changes. | review discussion (4 mentions)",
  "review-bar | 4 | Update the changelog when the repository process requires it. | review discussion (4 mentions)",
  "review-bar | 2 | Keep large changes focused and explain their risk and verification in the pull request. | pull request change sizes",
  "style | 3 | Use conventional commit prefixes when creating commits. | commit history",
  "style | 2 | Recent commit examples: `fix: one`. | commit history",
];

const changedFilesFact =
  "review-bar | 2 | Frequently changed files include `src/app.ts`. Check nearby tests and workflows before editing. | pull request files";

const factLines = (input: Source, includePullRequestChanges: boolean) =>
  extractFacts(input, testOptions({ includePullRequestChanges })).map((item) =>
    [item.sectionKey, item.weight, item.claim, ...item.evidence].join(" | "),
  );

test("every source of facts keeps its text, order and merging", () => {
  assert.deepEqual(factLines(source, true), [
    ...expectedFacts,
    changedFilesFact,
  ]);
});

test("without pull request changes only the changed files fact is left out", () => {
  assert.deepEqual(factLines(source, false), expectedFacts);
});

test("an empty source gives only the repository fact", () => {
  const empty: Source = {
    repo: source.repo,
    tree: [],
    treeSha: {},
    files: {},
    pullRequests: [],
    commits: [],
  };
  for (const includePullRequestChanges of [true, false])
    assert.deepEqual(factLines(empty, includePullRequestChanges), [
      expectedFacts[0],
    ]);
});
