/** Usage: node scripts/state_branch_measure.ts <owner/name> [size|concurrency|access]
 *
 * Measures the `co-maintainer-state` branch design before it is built: what the
 * branch weighs, what concurrent workflows lose, and who can read it. No AI
 * call and no product code.
 *
 * `<owner/name>` is a throwaway test repository. It is created private when it
 * does not exist, and `<owner/name>-other` next to it for the access test. Run
 * it on a fresh one. It needs `git` and a logged in `gh` with the `repo` and
 * `workflow` scopes, and it spends GitHub Actions minutes (about 30 minutes of
 * wall time for all three parts). Without a part name all three run. The two
 * repositories are left in place, so the runs can be read afterwards.
 *
 * The concurrency and access parts can run again on the same repository.
 * `MODES=group,retry` and `ROUNDS=1` (1 to 10, default 3) run a slice of the
 * concurrency part. The local temporary directory is removed on exit.
 *
 * The init output and the findings are generated from the pages in `docs/md`,
 * so they compress like English prose and every run writes the same bytes. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const STATE = "co-maintainer-state";
const HISTORY = "co-maintainer-state-history";
const REVIEWS = 50;
const PULL_REQUESTS = 10;
const WRITERS = 5;
const ROUNDS = Number(process.env.ROUNDS ?? 3);
/** Stands in for the time a review takes between reading and writing. */
const REVIEW_SECONDS = 30;
const MODES = ["none", "group", "queue", "retry"] as const;
type Mode = (typeof MODES)[number];
const chosen = process.env.MODES?.split(",") ?? MODES;

const [repo, part] = process.argv.slice(2);
if (!Number.isInteger(ROUNDS) || ROUNDS < 1 || ROUNDS > 10) {
  console.error("ROUNDS must be a whole number from 1 to 10");
  process.exit(2);
}
if (
  !repo?.includes("/") ||
  (part && !/^(size|concurrency|access)$/.test(part))
) {
  console.error(
    "Usage: node scripts/state_branch_measure.ts <owner/name> [size|concurrency|access]",
  );
  process.exit(2);
}
const other = `${repo}-other`;
const work = mkdtempSync(join(tmpdir(), "cm-state-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
// A signal skips the "exit" listeners unless it goes through process.exit.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
const url = (name: string) => `https://github.com/${name}.git`;

function run(cmd: string, args: string[], cwd = work, env = process.env) {
  return execFileSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}
const gh = (...args: string[]) => run("gh", args);
function succeeds(action: () => unknown): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** A local repository that pushes to `name` as the logged in `gh` user. Its
 * commits carry their own identity and are not signed, so the global git config
 * of the machine is not needed. */
function localRepo(name: string, label: string): (...args: string[]) => string {
  const dir = join(work, label);
  mkdirSync(dir);
  const git = (...args: string[]) =>
    run(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "-c",
        "user.name=state-measure",
        "-c",
        "user.email=state-measure@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      dir,
    );
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", url(name));
  return git;
}

function createRepo(name: string): void {
  if (succeeds(() => gh("repo", "view", name))) return;
  gh("repo", "create", name, "--private");
  const label = `seed-${name.split("/")[1]}`;
  const git = localRepo(name, label);
  write(join(work, label), "README.md", "Throwaway test repository.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Start");
  git("push", "-q", "origin", "main");
}

// Generated content.

const prose = (() => {
  const pages = join(dirname(fileURLToPath(import.meta.url)), "../docs/md");
  return readdirSync(pages)
    .sort()
    .map((name) => readFileSync(join(pages, name), "utf8"))
    .join("\n");
})();

/** `length` characters of the docs, starting at a place `seed` picks. */
function text(seed: number, length: number): string {
  const start = (seed * 7919) % (prose.length - length);
  return prose.slice(start, start + length);
}

/** About 130 KB: two guides and `RULES.json`. `syncs` counts the rewrites. */
function initOutput(syncs: number): Record<string, string> {
  const rules = Array.from({ length: 200 }, (_, i) => ({
    id: `R${i + 1}`,
    text: text(i + 1 + (i < syncs * 5 ? 1000 : 0), 280),
    sources: [{ pr: 100 + i, url: `https://github.com/o/r/pull/${100 + i}` }],
  }));
  return {
    "code-review.md": text(301, 30000) + "\n" + text(400 + syncs, 500),
    "pull-requests.md": text(302, 20000) + "\n" + text(500 + syncs, 500),
    "RULES.json": JSON.stringify({ version: 1, rules }, null, 2),
  };
}

function finding(review: number, index: number) {
  const seed = review * 10 + index;
  return {
    id: `f-${review}-${index}`,
    severity: `P${index % 4}`,
    path: `src/module_${seed % 37}.ts`,
    lineFrom: seed % 400,
    lineTo: (seed % 400) + 6,
    title: text(seed + 2000, 80),
    body: text(seed + 3000, 600),
    state: "new",
  };
}

// Part 1: size.

/** The pack a fresh clone of just these branches downloads, in KiB. */
function cloneKiB(label: string, branches: string[]): number {
  const git = localRepo(repo!, label);
  git(
    "-c",
    "fetch.unpackLimit=1",
    "fetch",
    "-q",
    "--no-tags",
    "origin",
    ...branches.map((b) => `+refs/heads/${b}:refs/heads/clone/${b}`),
  );
  const line = /^size-pack: (\d+)$/m.exec(git("count-objects", "-v"));
  return Number(line![1]);
}

function writeState(branch: string, squash: boolean): void {
  const label = `write-${branch}`;
  const git = localRepo(repo!, label);
  const dir = join(work, label);
  const findings = new Map<number, ReturnType<typeof finding>[]>();
  let parent: string | null = null;
  for (let review = 1; review <= REVIEWS; review++) {
    // A sync rewrites a little of the init output every 10 reviews.
    const output = initOutput(Math.floor(review / 10));
    for (const [name, body] of Object.entries(output)) write(dir, name, body);
    const pr = (review % PULL_REQUESTS) + 1;
    const list = findings.get(pr) ?? [];
    for (let i = 0; i < 4; i++) list.push(finding(review, i));
    findings.set(pr, list);
    write(dir, `findings/pr-${pr}.json`, JSON.stringify(list, null, 2));
    git("add", "-A");
    const tree = git("write-tree");
    const parents = squash || !parent ? [] : ["-p", parent];
    parent = git("commit-tree", tree, ...parents, "-m", `review ${review}`);
    git("push", "-q", "--force", "origin", `${parent}:refs/heads/${branch}`);
    if (review % 10 === 0) console.log(`  ${branch}: ${review} reviews`);
  }
  const bytes = git("ls-tree", "-r", "-l", parent!)
    .split("\n")
    .reduce((sum, line) => sum + Number(line.split(/\s+/)[3]), 0);
  console.log(`  files in the last commit: ${Math.round(bytes / 1024)} KiB`);
}

function size(): void {
  console.log("\n## 1. Size");
  const init = Object.values(initOutput(0)).join("").length;
  console.log(`  init output: ${Math.round(init / 1024)} KiB`);
  writeState(STATE, true);
  const squashed = cloneKiB("clone-state", [STATE]);
  const main = cloneKiB("clone-main", ["main"]);
  const both = cloneKiB("clone-both", ["main", STATE]);
  writeState(HISTORY, false);
  const history = cloneKiB("clone-history", [HISTORY]);
  const bothHistory = cloneKiB("clone-both-history", ["main", HISTORY]);
  console.log(`After ${REVIEWS} reviews, pack size of a fresh clone (KiB):`);
  console.table({
    "squashed to one commit": {
      "state branch": squashed,
      "main only": main,
      "main + state": both,
    },
    "no squashing": {
      "state branch": history,
      "main only": main,
      "main + state": bothHistory,
    },
  });
}

// Part 2: concurrent writes.

function writerWorkflow(mode: Mode, round: number): string {
  const concurrency =
    mode === "group" || mode === "queue"
      ? `concurrency:
  group: ${STATE}
  cancel-in-progress: false
${mode === "queue" ? "  queue: max\n" : ""}`
      : "";
  const push =
    mode === "retry"
      ? `for attempt in $(seq 1 10)
          do
            read_state
            add_write
            git push -q --force-with-lease=refs/heads/${STATE}:$old origin $new:refs/heads/${STATE} && exit 0
            sleep $((RANDOM % 5 + 1))
          done
          exit 1`
      : `add_write
          git push -q --force origin $new:refs/heads/${STATE}`;
  return `name: state-writer
on:
  pull_request:
    types: [synchronize]
permissions:
  contents: write
${concurrency}jobs:
  write:
    runs-on: ubuntu-latest
    steps:
      - env:
          TOKEN: \${{ github.token }}
          PR: \${{ github.event.pull_request.number }}
        run: |
          # mode ${mode}, round ${round}
          git config --global user.name state-writer
          git config --global user.email state-writer@example.invalid
          git init -q state
          cd state
          git remote add origin https://x-access-token:$TOKEN@github.com/$GITHUB_REPOSITORY
          read_state() {
            git fetch -q --depth=1 origin ${STATE}
            old=$(git rev-parse FETCH_HEAD)
            git checkout -q -f $old
          }
          add_write() {
            mkdir -p writes
            echo done > writes/pr-$PR
            git add -A
            new=$(git commit-tree $(git write-tree) -m "state of pull request $PR")
          }
          read_state
          sleep ${REVIEW_SECONDS}
          ${push}
`;
}

type Run = { headSha: string; status: string; conclusion: string };

async function finishedRuns(name: string, shas: string[]): Promise<Run[]> {
  for (let i = 0; i < 90; i++) {
    const runs = (
      JSON.parse(
        gh(
          "run",
          "list",
          "--repo",
          name,
          "--limit",
          "100",
          "--json",
          "headSha,status,conclusion",
        ),
      ) as Run[]
    ).filter((r) => shas.includes(r.headSha));
    const done = runs.filter((r) => r.status === "completed");
    if (done.length >= shas.length) return done;
    await sleep(10_000);
  }
  throw new Error(`the workflow runs of ${name} did not finish in 15 minutes`);
}

/** Opens a pull request with the headings some repositories require. */
function openPullRequest(name: string, branch: string): void {
  const open = ["--repo", name, "--head", branch, "--json", "number"];
  if (gh("pr", "list", ...open) !== "[]") return;
  const body = ["What changes", "Before", "After", "Why", "Checks"]
    .map((heading) => `## ${heading}\nMeasurement run.\n`)
    .join("\n");
  gh(
    "pr",
    "create",
    "--repo",
    name,
    "--head",
    branch,
    "--base",
    "main",
    "--title",
    branch,
    "--body",
    body,
  );
}

async function concurrency(): Promise<void> {
  console.log("\n## 2. Concurrent writes");
  const git = localRepo(repo!, "writers");
  const dir = join(work, "writers");
  git("fetch", "-q", "origin", "main");
  const branches = Array.from({ length: WRITERS }, (_, i) => `writer-${i + 1}`);
  for (const branch of branches) {
    git("checkout", "-q", "-B", branch, "origin/main");
    write(dir, `${branch}.txt`, `${branch}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", branch);
    git("push", "-q", "--force", "origin", branch);
    openPullRequest(repo!, branch);
  }
  const rows: Record<string, unknown>[] = [];
  for (const mode of MODES.filter((m) => chosen.includes(m))) {
    for (let round = 1; round <= ROUNDS; round++) {
      // Every round starts from a state branch with no writes in it.
      git("checkout", "-q", "--orphan", `reset-${mode}-${round}`);
      git("rm", "-rfq", "--ignore-unmatch", ".");
      write(dir, "round.txt", `${mode} ${round}\n`);
      git("add", "-A");
      git("commit", "-q", "-m", "reset");
      git("push", "-q", "--force", "origin", `HEAD:refs/heads/${STATE}`);
      const shas: string[] = [];
      for (const branch of branches) {
        git("checkout", "-q", "-f", branch);
        write(
          dir,
          ".github/workflows/state-writer.yml",
          writerWorkflow(mode, round),
        );
        git("add", "-A");
        git("commit", "-q", "-m", `${mode} ${round}`);
        shas.push(git("rev-parse", "HEAD"));
      }
      // One push each: with all five in one push, GitHub started no run for one.
      for (const branch of branches) git("push", "-q", "origin", branch);
      const runs = await finishedRuns(repo!, shas);
      git("fetch", "-q", "origin", STATE);
      const kept = git("ls-tree", "-r", "--name-only", "FETCH_HEAD")
        .split("\n")
        .filter((path) => path.startsWith("writes/")).length;
      const count = (c: string) =>
        runs.filter((r) => r.conclusion === c).length;
      const row = {
        mode,
        round,
        "writes kept": kept,
        "writes lost": WRITERS - kept,
        "runs green": count("success"),
        "runs cancelled": count("cancelled"),
        "runs failed": count("failure") + count("startup_failure"),
      };
      console.log(`  ${JSON.stringify(row)}`);
      rows.push(row);
    }
  }
  console.table(rows);
}

// Part 3: who can read the branch.

/** A workflow that tries to fetch the state branch of the test repository. */
function readerWorkflow(trigger: string, jobs: Record<string, string>): string {
  const body = Object.entries(jobs)
    .map(
      ([job, permissions]) => `  ${job}:
    runs-on: ubuntu-latest
    permissions: ${permissions}
    steps:
      - env:
          TOKEN: \${{ github.token }}
        run: |
          git init -q state
          cd state
          if git fetch -q --depth=1 https://x-access-token:$TOKEN@github.com/${repo} ${STATE}
          then echo "RESULT ${job} read"
          else echo "RESULT ${job} refused"
          fi
`,
    )
    .join("");
  return `name: state-reader\non: ${trigger}\njobs:\n${body}`;
}

async function runReader(
  name: string,
  trigger: string,
  jobs: Record<string, string>,
): Promise<string[]> {
  const label = `reader-${name.split("/")[1]}`;
  const git = localRepo(name, label);
  git("fetch", "-q", "origin", "main");
  git("checkout", "-q", "-B", "reader", "origin/main");
  const path = ".github/workflows/state-reader.yml";
  write(join(work, label), path, readerWorkflow(trigger, jobs));
  git("add", "-A");
  git("commit", "-q", "-m", `reader ${Date.now()}`);
  git("push", "-q", "--force", "origin", "reader");
  if (trigger === "pull_request") openPullRequest(name, "reader");
  const sha = git("rev-parse", "HEAD");
  await finishedRuns(name, [sha]);
  const id = gh(
    "run",
    "list",
    "--repo",
    name,
    "--commit",
    sha,
    "--json",
    "databaseId",
    "--jq",
    ".[0].databaseId",
  );
  const log = gh("run", "view", id, "--repo", name, "--log");
  return [...log.matchAll(/Z RESULT (\S+ (?:read|refused))/g)].map(
    (m) => m[1]!,
  );
}

async function access(): Promise<void> {
  console.log("\n## 3. Read access (private repository)");
  const git = localRepo(repo!, "access");
  if (!git("ls-remote", "origin", `refs/heads/${STATE}`)) {
    git("fetch", "-q", "origin", "main");
    git("push", "-q", "origin", `origin/main:refs/heads/${STATE}`);
  }
  const anonymous = succeeds(() =>
    run("git", ["ls-remote", url(repo!)], work, {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    }),
  );
  console.log(`  no credential: ${anonymous ? "read" : "refused"}`);
  const owner = git("ls-remote", "origin", `refs/heads/${STATE}`) !== "";
  console.log(`  repository owner: ${owner ? "read" : "refused"}`);
  console.log("  collaborators:");
  console.log(
    gh(
      "api",
      `repos/${repo}/collaborators`,
      "--jq",
      '.[] | "    \\(.login) \\(.role_name)"',
    ),
  );
  for (const result of await runReader(repo!, "pull_request", {
    "same-repo-contents-read": "{ contents: read }",
    "same-repo-no-permissions": "{}",
  })) {
    console.log(`  GITHUB_TOKEN ${result}`);
  }
  for (const result of await runReader(other, "push", {
    "other-repo-contents-write": "{ contents: write }",
  })) {
    console.log(`  GITHUB_TOKEN ${result}`);
  }
  const settings = gh(
    "api",
    `repos/${repo}/actions/permissions/fork-pr-workflows-private-repos`,
  );
  console.log(`  fork pull request workflow settings: ${settings}`);
}

createRepo(repo);
if (!part || part === "access") createRepo(other);
if (!part || part === "size") size();
if (!part || part === "concurrency") await concurrency();
if (!part || part === "access") await access();
