/** The GitHub Action's serverless mode: a local review in a CI checkout, with
 * `CM_SERVERLESS=1` and an empty repos directory, as `scripts/action_run.sh`
 * sets them.
 *
 * The first run finds no state branch and reviews without guides. Then the
 * branch is pushed with a guide in it, and the next run reads it. */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { finding, type AiRule } from "../fake_ai.ts";
import { check, defineFlow, type CheckResult, type Sim } from "../flow.ts";
import { SAMPLE_REPO, SAMPLE_REPO_NAME } from "../sample_repo.ts";
import { clientCheckout, type Checkout } from "./remote_support.ts";

const INIT_LINE =
  "Run the co-maintainer init workflow to teach the review this repository.";
const RULE = "Name the unit of every duration in seconds.";

const AI: AiRule[] = [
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

async function review(sim: Sim, checkout: Checkout): Promise<Outcome> {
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
      "--fresh",
    ],
    {
      cwd: checkout.dir,
      env: {
        CM_SERVERLESS: "1",
        ...sshEnv(checkout),
        CM_REPOS_DIR: join(sim.world.root, "serverless-repos"),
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

function checks(sim: Sim): CheckResult[] {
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
        sim.repo(SAMPLE_REPO_NAME);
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
  ],
  checks,
});
