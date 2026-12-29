/** `set --repo` applies its groups of settings in a fixed order: the order of
 * the summary line, which error wins when two values are wrong, and what is
 * written to app.db before the config file. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { configPath, readConfig } from "../../config.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { activateRepo, getRepo } from "../../store/repos.ts";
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
    assert.equal(both.length, 3);
    assert.equal(
      both[0],
      "[set] updated acme/widgets on the dashboard: use_codegraph=1",
    );
    assert.match(both[1]!, /^\[set\] updated acme\/widgets: highModel=big$/);
    assert.equal(getRepo("acme/widgets")?.use_codegraph, 1);
    assert.equal(readConfig().repos?.["acme/widgets"]?.highModel, "big");
  } finally {
    await closeAppDb();
  }
});
