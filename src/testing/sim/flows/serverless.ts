/** The GitHub Action's serverless mode: a local review in a CI checkout, with
 * `CM_SERVERLESS=1` and an empty repos directory, as `scripts/action_run.sh`
 * sets them.
 *
 * The first run finds no state branch and reviews without guides. Then the
 * branch is pushed with a guide in it, and the next run reads it. Two rounds
 * of one pull request show the finding state kept in the branch, and `init`
 * writes the branch itself. */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { finding, type AiRule } from "../fake_ai.ts";
import { check, defineFlow, type CheckResult, type Sim } from "../flow.ts";
import { SAMPLE_REPO, SAMPLE_REPO_NAME } from "../sample_repo.ts";
import { INIT_AI } from "./init.ts";
import { clientCheckout, type Checkout } from "./remote_support.ts";

const INIT_LINE =
  "Run the co-maintainer init workflow to teach the review this repository.";
const RULE = "Name the unit of every duration in seconds.";

const FIRST_TITLE = "A blocking finding";
const SECOND_TITLE = "WAIT has no unit";

const AI: AiRule[] = [
  {
    name: "second round of the pull request",
    job: "review_local",
    prompt: /PREVIOUS FINDINGS/,
    reply: {
      json: {
        findings: [],
        previousFindings: [
          { id: "F1", state: "open" },
          { id: "F2", state: "closed" },
        ],
      },
    },
  },
  {
    name: "first round of the pull request",
    job: "review_local",
    prompt: /WAIT_MS/,
    reply: {
      findings: [
        finding({
          path: "src/math.ts",
          line: 1,
          title: FIRST_TITLE,
          severity: "P1",
          blocking: true,
        }),
        finding({ path: "src/wait.ts", line: 1, title: SECOND_TITLE }),
      ],
    },
  },
  ...INIT_AI,
  {
    name: "instruction rules",
    job: "synth_instructions",
    reply: {
      json: {
        rules: [
          {
            rule: "Use named exports.",
            scope: "",
            sources: ["AGENTS.md:1"],
          },
        ],
      },
    },
  },
  {
    name: "serverless review",
    job: "review_local",
    prompt: /[\s\S]*/,
    reply: {
      findings: [
        finding({
          path: "src/math.ts",
          line: 1,
          title: "A blocking finding",
          severity: "P1",
          blocking: true,
        }),
      ],
    },
  },
];

/** Git reaches the checkout's SSH origin through its stand-in. The sandbox
 * turns SSH off for every other git command. */
function sshEnv(checkout: Checkout): Record<string, string> {
  return {
    GIT_ALLOW_PROTOCOL: "file:ssh",
    GIT_SSH_COMMAND: checkout.git(["config", "core.sshCommand"]),
  };
}

type Outcome = { exit: number; summary: string; prompt: string };

async function review(
  sim: Sim,
  checkout: Checkout,
  /** Keys the finding state, as the Action does. Without it the run is
   * fresh. */
  pullNumber?: number,
): Promise<Outcome> {
  const summaryPath = sim.world.useStepSummary();
  rmSync(summaryPath, { force: true });
  const options = sim.options();
  const run = await sim.cli(
    [
      "review",
      "--output=github",
      "--disable-codegraph",
      "--to-branch=main",
      "--branch=feature",
      `--ai=${options.ai}`,
      `--ai-key=${options.aiToken}`,
      `--low-model=${options.lowModel}`,
      `--high-model=${options.highModel}`,
      ...(pullNumber ? [] : ["--fresh"]),
    ],
    {
      cwd: checkout.dir,
      env: {
        CM_SERVERLESS: "1",
        ...sshEnv(checkout),
        CM_REPOS_DIR: join(sim.world.root, "serverless-repos"),
        ...(pullNumber ? { CM_PR_NUMBER: String(pullNumber) } : {}),
      },
    },
  );
  return {
    exit: run.exitCode,
    summary: existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : "",
    prompt: run
      .ai()
      .map((call) => JSON.stringify(call))
      .join("\n"),
  };
}

/** The branch as origin holds it. */
function stateBranch(checkout: Checkout) {
  const before = { ...process.env };
  Object.assign(process.env, sshEnv(checkout));
  try {
    checkout.git(["fetch", "-q", "origin", "co-maintainer-state"]);
  } finally {
    // Assigning `undefined` to a variable would set the string.
    for (const name of Object.keys(sshEnv(checkout))) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
  return {
    commits: checkout.git(["rev-list", "--count", "FETCH_HEAD"]),
    files: checkout
      .git(["ls-tree", "-r", "--name-only", "FETCH_HEAD"])
      .split("\n"),
    read: (path: string) => checkout.git(["show", `FETCH_HEAD:${path}`]),
  };
}

function checks(sim: Sim): CheckResult[] {
  const init = sim.state.init as
    | { commits: string; files: string[] }
    | undefined;
  const first = sim.state.first as Outcome | undefined;
  const second = sim.state.second as Outcome | undefined;
  const branch = sim.state.branch as
    | { commits: string; files: string[]; states: string[] }
    | undefined;
  const bare = sim.state.bare as Outcome | undefined;
  const taught = sim.state.taught as Outcome | undefined;
  return [
    check(
      "with no state branch the review runs and the summary ends with the init line",
      bare?.summary.trimEnd().endsWith(INIT_LINE) === true,
      bare?.summary ?? "",
    ),
    check(
      "a blocking finding fails the step",
      bare?.exit === 1 && taught?.exit === 1,
      `exit ${bare?.exit} and ${taught?.exit}`,
    ),
    check(
      "with a state branch the review is sent its rules and has no init line",
      taught?.prompt.includes(RULE) === true &&
        bare?.prompt.includes(RULE) === false &&
        !taught.summary.includes(INIT_LINE),
      taught?.summary ?? "",
    ),
    check(
      "the first round of a pull request labels its findings new",
      first?.summary.includes("2 new") === true,
      first?.summary ?? "",
    ),
    check(
      "the next round labels an unchanged finding still open and a fixed one closed",
      new RegExp(`\\| still open \\|.*${FIRST_TITLE}`).test(
        second?.summary ?? "",
      ) &&
        new RegExp(`\\| closed \\|.*${SECOND_TITLE}`).test(
          second?.summary ?? "",
        ),
      second?.summary ?? "",
    ),
    check(
      "init writes the rules to the branch as its one commit",
      init?.commits === "1" &&
        init.files.join() === "INSTRUCTIONS.md,RULES.json",
      JSON.stringify(init),
    ),
    check(
      "init and the reviews leave the branch with one commit that has both",
      branch?.commits === "1" &&
        branch.files.includes("RULES.json") &&
        branch.files.includes("reviews/pr-7.json") &&
        branch.states.join() === "open,closed",
      JSON.stringify(branch),
    ),
  ];
}

export default defineFlow({
  name: "serverless",
  description:
    "the Action's serverless mode reviews in the checkout, with the rules of the co-maintainer-state branch when there is one",
  ai: AI,
  skipInherited: {
    "one system prompt per conversation":
      "the two runs are two reviews, without and with the rules",
  },
  steps: [
    {
      name: "review with no state branch",
      async run(sim) {
        sim.repo(SAMPLE_REPO_NAME, {
          ...SAMPLE_REPO,
          "AGENTS.md": "- Use named exports.\n",
        });
        const checkout = clientCheckout(sim, SAMPLE_REPO_NAME, "ci-serverless");
        checkout.git(["checkout", "-q", "-b", "feature"]);
        checkout.write({
          "src/math.ts": `${SAMPLE_REPO["src/math.ts"]}\nexport const WAIT = 5;\n`,
        });
        checkout.commit("Add WAIT");
        sim.state.checkout = checkout;
        sim.state.bare = await review(sim, checkout);
      },
    },
    {
      name: "review with a state branch",
      async run(sim) {
        const checkout = sim.state.checkout as Checkout;
        checkout.git(["checkout", "-q", "--orphan", "co-maintainer-state"]);
        checkout.git(["rm", "-qrf", "."]);
        checkout.write({ "PR_REVIEW_GUIDE.md": `${RULE}\n` });
        checkout.commit("State");
        const before = { ...process.env };
        Object.assign(process.env, sshEnv(checkout));
        try {
          checkout.git(["push", "-q", "origin", "co-maintainer-state"]);
        } finally {
          // Assigning `undefined` to a variable would set the string.
          for (const name of Object.keys(sshEnv(checkout))) {
            if (before[name] === undefined) delete process.env[name];
            else process.env[name] = before[name];
          }
        }
        checkout.git(["checkout", "-qf", "feature"]);
        sim.state.taught = await review(sim, checkout);
      },
    },
    {
      name: "init writes the branch",
      async run(sim) {
        const checkout = sim.state.checkout as Checkout;
        const options = sim.options();
        const run = await sim.cli(
          [
            "init",
            SAMPLE_REPO_NAME,
            "--auth=pat",
            `--ai=${options.ai}`,
            `--ai-key=${options.aiToken}`,
            `--low-model=${options.lowModel}`,
            `--high-model=${options.highModel}`,
          ],
          {
            cwd: checkout.dir,
            env: {
              CM_SERVERLESS: "1",
              ...sshEnv(checkout),
              CM_REPOS_DIR: join(sim.world.root, "serverless-init-repos"),
              // A runner of its own: what `init` saves reaches no review.
              CM_CONFIG_PATH: join(sim.world.root, "serverless-init.json"),
              GITHUB_TOKEN: options.githubPat!,
            },
          },
        );
        if (run.exitCode !== 0) throw new Error(run.stderr);
        const branch = stateBranch(checkout);
        sim.state.init = { commits: branch.commits, files: branch.files };
      },
    },
    {
      name: "two rounds of one pull request",
      async run(sim) {
        const checkout = sim.state.checkout as Checkout;
        checkout.write({ "src/wait.ts": "export const WAIT_MS = 5;\n" });
        checkout.commit("Add WAIT_MS");
        sim.state.first = await review(sim, checkout, 7);
        checkout.write({ "src/wait.ts": "export const WAIT_SECONDS = 5;\n" });
        checkout.commit("Name the unit");
        sim.state.second = await review(sim, checkout, 7);
        const branch = stateBranch(checkout);
        sim.state.branch = {
          commits: branch.commits,
          files: branch.files,
          states: (
            JSON.parse(branch.read("reviews/pr-7.json")) as {
              findings: { state: string }[];
            }
          ).findings.map((row) => row.state),
        };
      },
    },
  ],
  checks,
});
