/** `set --repo` applies its groups of settings in a fixed order: the order of
 * the summary line, which error wins when two values are wrong, and what is
 * written to app.db before the config file. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { configPath, readConfig } from "../../config.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import {
  activateRepo,
  getRepo,
  updateRepoSettings,
} from "../../store/repos.ts";
import { isolateTestFile } from "../../testing/locations.ts";
import { runSet } from "./set.ts";

isolateTestFile();

const REPO = "--repo=acme/widgets";

/** The lines `set` printed. */
async function printed(args: string[]): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: unknown) => void lines.push(String(line));
  try {
    await runSet([REPO, ...args]);
  } finally {
    console.log = log;
  }
  return lines;
}

test("one call saves every group, in order, and unset then set sets", async () => {
  const lines = await printed([
    "--remake-cron=0 1 * * *",
    "--low-model=small",
    "--review-system-prompt=hi",
    "--review-exclude-glob=a/**",
    "--mcp-allow-forks=false",
    "--review-diff-max-chars=10",
    "--gh-concurrent=2",
    "--diagram-runtime=mermaid",
    "--unset=ai",
    "--ai=anthropic",
    "--unset=review-read-diff-max-chars",
  ]);
  assert.deepEqual(lines, [
    "[set] updated acme/widgets: reviewReadDiffMaxChars (unset), diagramRuntime=mermaid, ghConcurrent=2, reviewDiffMaxChars=10, mcpAllowForks=false, reviewExcludeGlobs=a/**, reviewSystemPrompt=hi, ai=anthropic, lowModel=small, remakeCron=0 1 * * *, remakeCronDraft (unset)",
    `Saved to ${configPath()}`,
  ]);
  assert.deepEqual(readConfig().repos?.["acme/widgets"], {
    diagramRuntime: "mermaid",
    ghConcurrent: 2,
    reviewDiffMaxChars: 10,
    mcpAllowForks: false,
    reviewExcludeGlobs: ["a/**"],
    reviewSystemPrompt: "hi",
    remakeCron: "0 1 * * *",
    initFallback: { ai: "anthropic", lowModel: "small" },
  });
});

test("of two wrong values, the earlier group is the one reported", async () => {
  const wrong = [
    ["--gh-concurrent=0", /--gh-concurrent/],
    ["--review-diff-max-chars=x", /--review-diff-max-chars/],
    ["--mcp-allow-forks=x", /--mcp-allow-forks/],
    ["--guide-full-every=x", /--guide-full-every/],
    ["--review-event=x", /--review-event/],
    ["--remake-cron=x", /--remake-cron/],
    ["--auto-review=x", /--auto-review/],
  ] as const;
  for (let i = 1; i < wrong.length; i++) {
    await assert.rejects(
      runSet([REPO, wrong[i]![0], wrong[i - 1]![0]]),
      wrong[i - 1]![1],
    );
  }
});

test("a wrong value is refused with the whole message", async () => {
  const refused = [
    ["--repo=bad", "--repo must look like owner/repo"],
    [
      "--gh-concurrent=two",
      "--gh-concurrent must be an integer between 1 and 16",
    ],
    [
      "--remake-cron=x",
      "--remake-cron: a cron expression needs 5 fields: minute, hour, day of month, month, day of week",
    ],
  ] as const;
  for (const [arg, message] of refused) {
    const args = arg.startsWith("--repo=") ? [arg] : [REPO, arg];
    await assert.rejects(runSet(args), { message });
  }
});

test("dashboard switches go to app.db, then the rest to the config", async () => {
  await openAppDb();
  try {
    activateRepo("acme/widgets", undefined);
    const before = readConfig().repos?.["acme/widgets"];

    const only = await printed(["--skip-drafts=true"]);
    assert.deepEqual(only, [
      '[set] updated acme/widgets on the dashboard: skip_drafts=1, review_policy_json="legacy"',
    ]);
    assert.deepEqual(readConfig().repos?.["acme/widgets"], before);

    const both = await printed(["--codegraph=on", "--high-model=big"]);
    assert.deepEqual(both, [
      "[set] updated acme/widgets on the dashboard: use_codegraph=1",
      "[set] updated acme/widgets: highModel=big",
      `Saved to ${configPath()}`,
    ]);
    assert.equal(getRepo("acme/widgets")?.use_codegraph, 1);
    assert.deepEqual(readConfig().repos?.["acme/widgets"], {
      ...before,
      highModel: "big",
    });
  } finally {
    await closeAppDb();
  }
});

test("a refused dashboard write leaves the config as it was", async () => {
  await openAppDb();
  try {
    activateRepo("acme/policy", undefined);
    updateRepoSettings("acme/policy", { review_policy_json: '"{}"' });
    const before = readConfig().repos;
    const refused = [
      [
        "--repo=acme/absent",
        "--skip-bots=true",
        "acme/absent is not on the dashboard yet. Run init for it, or add it from the dashboard first.",
      ],
      [
        "--repo=acme/policy",
        "--skip-bots=true",
        "acme/policy uses a review policy, so --auto-review, --skip-drafts and --skip-bots do not apply. Pass --review-policy=legacy first, or change the policy.",
      ],
    ] as const;
    for (const [repo, flag, message] of refused) {
      await assert.rejects(runSet([repo, flag, "--gh-concurrent=3"]), {
        message,
      });
    }
    await assert.rejects(
      runSet([
        "--repo=acme/policy",
        "--review-policy=nonsense",
        "--gh-concurrent=3",
      ]),
      /^\w*Error: --review-policy: /,
    );
    assert.deepEqual(readConfig().repos, before);
  } finally {
    await closeAppDb();
  }
});
