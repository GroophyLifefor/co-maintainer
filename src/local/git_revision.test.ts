import { deepStrictEqual, rejects } from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Run } from "../pr/checkout.ts";
import { removePath, tempDirSync } from "../testing/runtime.ts";
import { buildLocalRevision, perFileUnifiedPatch } from "./git_revision.ts";

test("perFileUnifiedPatch: extracts hunk body from single-file diff", async () => {
  const stdout =
    "diff --git a/src/a.ts b/src/a.ts\n" +
    "index 111..222 100644\n" +
    "--- a/src/a.ts\n" +
    "+++ b/src/a.ts\n" +
    "@@ -1 +1 @@\n" +
    "-old\n" +
    "+new\n";
  const run: Run = async (cmd, args) => {
    if (cmd !== "git" || !args.includes("src/a.ts")) {
      throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
    }
    return { code: 0, stdout, stderr: "" };
  };
  const patch = await perFileUnifiedPatch("/repo", "abc123", "src/a.ts", run);
  if (!patch.startsWith("@@") || !patch.includes("+new")) {
    throw new Error(patch);
  }
});

const DIFF = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "-M",
];

/** A git that answers by the kind of call and keeps every argument list. */
function fakeGit(answers: {
  nameStatus?: string;
  numstat?: string;
  unified?: string;
  perFile?: Record<string, string>;
  untracked?: string;
  fail?: string[];
}): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  const run: Run = async (_cmd, args) => {
    calls.push(args);
    let kind = "unified";
    if (args.includes("ls-files")) kind = "untracked";
    else if (args.includes("--name-status")) kind = "nameStatus";
    else if (args.includes("--numstat")) kind = "numstat";
    else if (args.includes("--")) kind = "perFile";
    const stdout =
      kind === "perFile"
        ? (answers.perFile?.[args.at(-1) ?? ""] ?? "")
        : String(answers[kind as "unified"] ?? "");
    const code = answers.fail?.includes(kind) ? 1 : 0;
    return { code, stdout, stderr: "" };
  };
  return { run, calls };
}

function diffOf(path: string, line: string): string {
  return `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n+${line}\n`;
}

function trackedFile(path: string, fields: Record<string, unknown>) {
  return {
    path,
    previousPath: null,
    status: "modified",
    binary: false,
    additions: 0,
    deletions: 0,
    patch: "",
    ...fields,
  };
}

const STATUSES = "M\0z.ts\0R100\0old.ts\0new.ts\0D\0gone.ts\0M\0img.png\0";
const STATS = "1\t2\tz.ts\0" + "3\t0\tnew.ts\0" + "-\t-\timg.png\0";

test("buildLocalRevision: asks for a file's own diff only when the bulk diff misses it", async () => {
  const { run, calls } = fakeGit({
    nameStatus: STATUSES,
    numstat: STATS,
    unified: diffOf("z.ts", "bulk"),
    perFile: { "new.ts": diffOf("new.ts", "own") },
  });
  const built = await buildLocalRevision("/repo", "base", "main", run, "head");
  deepStrictEqual(calls, [
    [...DIFF, "--name-status", "-z", "base", "head"],
    [...DIFF, "--numstat", "-z", "base", "head"],
    [...DIFF, "--unified=3", "base", "head"],
    [...DIFF, "--unified=3", "base", "head", "--", "new.ts"],
  ]);
  deepStrictEqual(built, {
    revision: {
      files: [
        trackedFile("gone.ts", { status: "removed" }),
        trackedFile("img.png", { binary: true }),
        trackedFile("new.ts", {
          status: "renamed",
          previousPath: "old.ts",
          additions: 3,
          patch: "@@ -1 +1 @@\n+own\n",
        }),
        trackedFile("z.ts", {
          additions: 1,
          deletions: 2,
          patch: "@@ -1 +1 @@\n+bulk\n",
        }),
      ],
      title: "",
      description: "",
      baseLabel: "main",
      producer: "local",
    },
    warnings: [],
  });
});

test("buildLocalRevision: a failed bulk diff is replaced file by file, its output unread", async () => {
  const { run, calls } = fakeGit({
    nameStatus: STATUSES,
    numstat: STATS,
    unified: diffOf("z.ts", "ignored"),
    perFile: { "z.ts": diffOf("z.ts", "own") },
    fail: ["unified"],
  });
  const built = await buildLocalRevision("/repo", "base", "main", run, "head");
  deepStrictEqual(
    calls.slice(3).map((args) => args.slice(DIFF.length)),
    [
      ["--unified=3", "base", "head", "--", "z.ts"],
      ["--unified=3", "base", "head", "--", "new.ts"],
    ],
  );
  deepStrictEqual(
    built.revision.files.map((file) => file.patch),
    ["", "", "", "@@ -1 +1 @@\n+own\n"],
  );
});

test("buildLocalRevision: a failed name-status diff throws after all three diffs ran", async () => {
  const { run, calls } = fakeGit({ fail: ["nameStatus"] });
  await rejects(buildLocalRevision("/repo", "base", "main", run), {
    code: "internal",
    message: "git diff failed.",
  });
  deepStrictEqual(calls.length, 3);
});

test("buildLocalRevision: adds untracked files once, in path order, with warnings", async () => {
  const root = tempDirSync();
  try {
    writeFileSync(join(root, "a.txt"), "hello\n");
    const { run, calls } = fakeGit({
      nameStatus: "M\0z.ts\0",
      unified: diffOf("z.ts", "bulk"),
      untracked: "z.ts\0missing.txt\0a.txt\0a.txt\0",
    });
    const built = await buildLocalRevision(root, "base", "main", run);
    deepStrictEqual(calls.slice(3), [
      [
        "-c",
        "core.quotePath=false",
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ],
    ]);
    deepStrictEqual(built.revision.files, [
      trackedFile("a.txt", {
        status: "added",
        additions: 1,
        patch: "@@ -0,0 +1,1 @@\n+hello\n",
      }),
      trackedFile("z.ts", { patch: "@@ -1 +1 @@\n+bulk\n" }),
    ]);
    deepStrictEqual(built.warnings, [
      {
        code: "untracked_unreadable",
        message: "Could not read untracked file: missing.txt",
      },
    ]);
  } finally {
    await removePath(root, { recursive: true });
  }
});

test("buildLocalRevision: a failed untracked listing adds nothing", async () => {
  const { run } = fakeGit({ untracked: "a.txt\0", fail: ["untracked"] });
  const built = await buildLocalRevision("/repo", "base", "main", run);
  deepStrictEqual([built.revision.files, built.warnings], [[], []]);
});
