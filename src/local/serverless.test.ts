import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { githubSummary } from "../cli/review_github.ts";
import type { HumanFinding } from "../review/review_result.ts";
import { runCommand } from "../pr/checkout.ts";
import type { ResolvedFinding } from "../review/carry_over.ts";
import type { RevisionFile } from "../review/revision.ts";
import { tempDirSync } from "../testing/runtime.ts";
import {
  nextPullState,
  previousFromState,
  writeStateBranch,
  initChanges,
  loadPullState,
  MAX_PULL_STATE_BYTES,
  pullStatePath,
} from "./serverless.ts";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** A bare origin and a checkout of it, removed when the test ends. */
function repository(t: TestContext): { origin: string; checkout: string } {
  const dir = tempDirSync();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "--bare", "origin.git");
  git(dir, "clone", "-q", "origin.git", "checkout");
  return {
    origin: join(dir, "origin.git"),
    checkout: join(dir, "checkout"),
  };
}

const branch = (origin: string) => ({
  commits: git(origin, "rev-list", "--count", "co-maintainer-state"),
  files: git(origin, "ls-tree", "-r", "--name-only", "co-maintainer-state"),
});

test("every write leaves one commit that keeps the files of earlier writes", async (t) => {
  const { origin, checkout } = repository(t);
  await writeStateBranch(checkout, "origin", { "RULES.json": "{}" }, "one");
  await writeStateBranch(
    checkout,
    "origin",
    { "reviews/pr-1.json": "1" },
    "two",
  );
  assert.deepEqual(branch(origin), {
    commits: "1",
    files: "RULES.json\nreviews/pr-1.json",
  });
  await writeStateBranch(checkout, "origin", { "RULES.json": null }, "three");
  assert.equal(branch(origin).files, "reviews/pr-1.json");
  // The checkout's own index is not touched.
  assert.equal(git(checkout, "status", "--porcelain"), "");
});

/** Runs `other` before each of the first `times` pushes, as a second run
 * that writes in between. */
function racing(times: number, other: () => Promise<void>): typeof runCommand {
  let left = times;
  return async (command, args, cwd, env) => {
    if (args[0] === "push" && left > 0) {
      left--;
      await other();
    }
    return runCommand(command, args, cwd, env);
  };
}

test("a write onto a branch that moved is made again on the new head", async (t) => {
  const { origin, checkout } = repository(t);
  let n = 0;
  const other = () =>
    writeStateBranch(checkout, "origin", { [`other-${++n}`]: "x" }, "other");
  await writeStateBranch(
    checkout,
    "origin",
    { mine: "x" },
    "mine",
    racing(1, other),
  );
  assert.equal(branch(origin).files, "mine\nother-1");
  await assert.rejects(
    writeStateBranch(
      checkout,
      "origin",
      { late: "x" },
      "late",
      racing(2, other),
    ),
    /Could not write the co-maintainer-state branch/,
  );
});

const file = (path: string, patch: string): RevisionFile => ({
  path,
  previousPath: null,
  status: "modified",
  binary: false,
  additions: 1,
  deletions: 0,
  patch,
});

const row = (
  id: string,
  state: ResolvedFinding["state"],
  carriedFromId: string | null = null,
): ResolvedFinding => ({
  id,
  state,
  path: "a.ts",
  lineFrom: 1,
  lineTo: 1,
  title: id,
  bodyMd: id,
  anchorText: null,
  severity: "P2",
  carriedFromId,
  firstSeenReviewId: null,
});

test("the stored state keeps no diff, and lines of code only for open findings", () => {
  const files = [file("a.ts", "@@ -1 +1 @@\n+same"), file("b.ts", "+old")];
  const first = nextPullState({
    headSha: "1",
    guideBuiltAt: null,
    files,
    visiblePaths: ["a.ts", "b.ts"],
    resolved: [{ ...row("x", "new"), anchorText: "+kept" }, row("y", "new")],
  });
  assert.equal(first.findings[0]!.anchorText, "+kept");
  assert.ok(!JSON.stringify(first).includes("+same"));
  const previous = previousFromState(first, {
    files: [files[0]!, file("b.ts", "+new")],
    title: "",
    description: "",
    baseLabel: "main",
    producer: "local",
  });
  assert.equal(previous.files[0]!.patch, files[0]!.patch);
  assert.notEqual(previous.files[1]!.patch, "+new");
  const second = nextPullState({
    headSha: "2",
    guideBuiltAt: null,
    files,
    visiblePaths: [],
    resolved: [
      row("x2", "open", "x"),
      { ...row("y2", "closed", "y"), anchorText: "+gone" },
    ],
  });
  assert.ok(!JSON.stringify(second).includes("+gone"));
  assert.deepEqual(
    second.findings.map((f) => [f.id, f.state]),
    [
      ["x2", "open"],
      ["y", "closed"],
    ],
  );
  const third = nextPullState({
    headSha: "3",
    guideBuiltAt: null,
    files,
    visiblePaths: [],
    resolved: [row("x3", "open", "x2")],
  });
  assert.deepEqual(
    third.findings.map((f) => f.id),
    ["x3"],
  );
  assert.deepEqual(
    previousFromState(second, {
      files,
      title: "",
      description: "",
      baseLabel: "main",
      producer: "local",
    }).findings.map((f) => f.id),
    ["x2"],
  );
});

test("the serverless summary labels new, still open and closed findings", () => {
  const findings: HumanFinding[] = (["new", "open", "closed"] as const).map(
    (state) => ({
      severity: "P1",
      blocking: true,
      state,
      path: "a.ts",
      lineFrom: 1,
      lineTo: 1,
      title: `the ${state} one`,
      body: "",
      suggestion: null,
    }),
  );
  const labelled = githubSummary({
    title: "t",
    findings,
    labelStates: true,
  });
  assert.match(labelled, /\| new \|.*the new one/);
  assert.match(labelled, /\| still open \|.*the open one/);
  assert.match(labelled, /\| P1 \| closed \|.*the closed one/);
  assert.match(labelled, /1 new · 1 still open · 1 closed · 2 blocking/);
  const plain = githubSummary({ title: "t", findings });
  assert.ok(!plain.includes("the closed one"));
  assert.match(plain, /1 new · 1 open · 1 closed/);
});

test("a stored state with a malformed entry reads as no state", async (t) => {
  const { checkout } = repository(t);
  const valid = nextPullState({
    headSha: "1",
    guideBuiltAt: null,
    files: [file("a.ts", "+a")],
    visiblePaths: ["a.ts"],
    resolved: [row("x", "new")],
  });
  const load = async (state: unknown) => {
    await writeStateBranch(
      checkout,
      "origin",
      { [pullStatePath(1)]: JSON.stringify(state) },
      "state",
    );
    return await loadPullState(checkout, "origin", 1);
  };
  assert.deepEqual(await load(valid), valid);
  for (const broken of [
    { files: [null] },
    { files: [{ path: "a.ts" }] },
    { visiblePaths: [1] },
    { findings: [null] },
    { findings: [{ id: "x" }] },
    { findings: [{ ...valid.findings[0], path: 1 }] },
    { findings: [{ ...valid.findings[0], lineFrom: "1" }] },
    { findings: [{ ...valid.findings[0], references: [null] }] },
    { findings: [{ ...valid.findings[0], state: "corrupt" }] },
    { headSha: undefined },
  ]) {
    assert.equal(await load({ ...valid, ...broken }), null);
  }
  const padding = "x".repeat(MAX_PULL_STATE_BYTES);
  assert.equal(
    await load({
      ...valid,
      findings: [{ ...valid.findings[0], bodyMd: padding }],
    }),
    null,
  );
});

test("only a missing init output is removed from the branch", async (t) => {
  const before = process.env.CM_REPOS_DIR;
  const repos = tempDirSync({ prefix: "cm-repos-" });
  t.after(() => rmSync(repos, { recursive: true, force: true }));
  process.env.CM_REPOS_DIR = repos;
  try {
    mkdirSync(join(repos, "o/r"), { recursive: true });
    writeFileSync(join(repos, "o/r/RULES.json"), "{}");
    const changes = await initChanges("o/r");
    assert.equal(changes["RULES.json"], "{}");
    assert.equal(changes["INSTRUCTIONS.md"], null);
    // A directory in the file's place: it is there and cannot be read.
    mkdirSync(join(repos, "o/r/INSTRUCTIONS.md"));
    await assert.rejects(initChanges("o/r"));
  } finally {
    if (before === undefined) delete process.env.CM_REPOS_DIR;
    else process.env.CM_REPOS_DIR = before;
  }
});
