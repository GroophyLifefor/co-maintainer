/** Pins what a round takes over from the last one: which files are sent
 * again, which findings are carried and how each is rechecked. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { normalizeBody } from "../review/revision.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { insertFinding, setFindingPosted } from "../store/findings.ts";
import { insertReview } from "../store/reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import type { Json } from "../types.ts";
import { prepareCarryOver } from "./review.ts";

isolateTestFile();

type Input = Parameters<typeof prepareCarryOver>[0];

const REPO = "acme/widgets";

function patch(line: string): string {
  return `@@ -0,0 +1 @@\n+${line}`;
}

function pullFile(filename: string, line: string): Json {
  return { filename, status: "added", patch: patch(line), additions: 1 };
}

function stored(path: string, text: string) {
  return {
    path,
    previousPath: null,
    status: "added",
    binary: false,
    additions: 1,
    deletions: 0,
    patch: text,
  };
}

// `edited` changed, `late` is new. `same` and `dropped` did not change, but
// the last round never showed `dropped` to the model. The comparison lists
// only `edited`.
const publishFiles = [
  pullFile("src/edited.ts", "const edited = 2"),
  pullFile("src/same.ts", "const same = 1"),
  pullFile("src/late.ts", "const late = 1"),
  pullFile("src/dropped.ts", "const dropped = 1"),
];
const PATHS = publishFiles.map((file) => String(file.filename));

const subjectRevision = {
  subject_id: "subject",
  review_id: "first",
  files_json: JSON.stringify([
    stored("src/edited.ts", patch("const edited = 1")),
    // An imported round holds a hash in place of the patch.
    stored(
      "src/same.ts",
      createHash("sha256")
        .update(normalizeBody(patch("const same = 1")))
        .digest("hex"),
    ),
    stored("src/dropped.ts", patch("const dropped = 1")),
  ]),
  visible_paths_json: JSON.stringify(["src/edited.ts", "src/same.ts"]),
  guide_built_at: null,
  created_at: "2026-12-01T00:00:00Z",
} as Input["subjectRevision"];

const CARRY_PROMPT = `PREVIOUS FINDINGS (this run has two separate jobs):
1. Scan the DIFF from scratch for every actionable violation under the
   current review guide, exactly as a first review would. Do not let the
   list below shorten or replace that scan. A changed file can contain a
   new finding even when a previous finding already covers its location.
2. For each entry under VERIFY, decide whether the code in the DIFF still
   has that problem. An entry whose file is unchanged stays open unless
   the DIFF fixes it in another file. A maintainer reply that shows the
   finding is wrong is a reason to close it, an unexplained objection is
   not. Report every decision in a final section headed
   exactly "## Previous findings", one line per id, exactly as
   "- F1: open path:from-to" or "- F1: closed".
Do not repeat an open previous finding under "## Findings". Report there
only findings from job 1 that are not already covered below.

VERIFY:
F1 · file unchanged since the last review, the fix may be in another file · src/same.ts:1
on-same
on-same body
`;

async function carry(
  input: Partial<Input>,
  pages: (...args: unknown[]) => Promise<Json[]> = () => Promise.resolve([]),
) {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    insertReview({
      id: "first",
      repo: REPO,
      prNumber: 7,
      jobId: "job-first",
      headSha: "first",
      baseSha: "base",
      scope: "whole-pr",
      model: "fake",
      round: 1,
    });
    for (const [id, path] of [
      ["on-same", "src/same.ts"],
      ["on-no-file", null],
    ] as const) {
      insertFinding({
        id,
        reviewId: "first",
        severity: "P1",
        path: path ?? undefined,
        lineFrom: 1,
        lineTo: 1,
        title: id,
        bodyMd: `${id} body`,
        anchorText: "const same = 1",
      });
      setFindingPosted(id, `comment-${id}`);
    }
    const logs: string[] = [];
    const result = await prepareCarryOver({
      job: { repo: REPO, pr_number: 7 } as Input["job"],
      github: { pages } as unknown as Input["github"],
      pr: { title: "Change", body: "", base: { ref: "main" } } as Input["pr"],
      scope: "incremental",
      files: [publishFiles[0]!],
      publishFiles,
      priorReviews: undefined,
      companions: {} as Input["companions"],
      subjectRevision,
      companionChanged: false,
      guidesBefore: { guideBuiltAt: null } as Input["guidesBefore"],
      guideRebuilt: false,
      imported: false,
      signal: undefined,
      log: (level, message) => logs.push(`${level} ${message}`),
      ...input,
    });
    return { ...result, logs };
  } finally {
    // Each resource is released even when the one before it fails.
    try {
      await closeAppDb();
    } finally {
      try {
        await removePath(dir, { recursive: true });
      } finally {
        if (original === undefined) deleteEnv("CM_APP_DB");
        else setEnv("CM_APP_DB", original);
      }
    }
  }
}

const names = (files: Json[] | undefined) =>
  files?.map((file) => file.filename);

test("an incremental round sends what the comparison left out and carries only findings with a path", async () => {
  const result = await carry({});
  assert.equal(result.catchesUp, true);
  assert.equal(result.revision.baseLabel, "origin/main");
  assert.deepEqual(result.extras.unchangedPaths, ["src/same.ts"]);
  assert.deepEqual(names(result.extras.resend), [
    "src/late.ts",
    "src/dropped.ts",
  ]);
  assert.equal(result.carryPrevious?.files[1]?.patch, patch("const same = 1"));
  assert.deepEqual(
    result.carryPrevious?.findings.map((finding) => finding.id),
    ["on-same"],
  );
});

test("the whole result and the GitHub calls of an incremental round", async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const priorReviews: Json[] = [{ id: 1 }];
  const companions = { files: [] } as unknown as NonNullable<
    Input["companions"]["extras"]
  >;
  const pr = {
    title: "Change",
    body: "",
    base: { ref: "main" },
  } as Input["pr"];
  const result = await carry(
    {
      pr,
      priorReviews,
      signal,
      companions: { extras: companions } as Input["companions"],
    },
    (...args: unknown[]) => {
      calls.push(String(args[0]));
      return Promise.resolve([]);
    },
  );
  assert.deepEqual(calls, ["repos/acme/widgets/pulls/7/comments"]);
  assert.deepEqual(result, {
    logs: [],
    revision: {
      files: [
        stored("src/edited.ts", patch("const edited = 2")),
        stored("src/same.ts", patch("const same = 1")),
        stored("src/late.ts", patch("const late = 1")),
        stored("src/dropped.ts", patch("const dropped = 1")),
      ],
      title: "Change",
      description: "",
      baseLabel: "origin/main",
      producer: "github",
    },
    catchesUp: true,
    extras: {
      catchesUp: true,
      signal,
      prefetched: { pull: pr, files: publishFiles, reviews: priorReviews },
      mcpForkRule: true,
      companions,
      unchangedPaths: ["src/same.ts"],
      resend: [publishFiles[2], publishFiles[3]],
      carryPrompt: CARRY_PROMPT,
    },
    carryPrevious: {
      files: [
        stored("src/edited.ts", patch("const edited = 1")),
        stored("src/same.ts", patch("const same = 1")),
        stored("src/dropped.ts", patch("const dropped = 1")),
      ],
      visiblePaths: new Set(["src/edited.ts", "src/same.ts"]),
      findings: [
        {
          id: "on-same",
          path: "src/same.ts",
          lineFrom: 1,
          lineTo: 1,
          title: "on-same",
          bodyMd: "on-same body",
          anchorText: "const same = 1",
          references: [],
          severity: "P1",
          firstSeenReviewId: "first",
          replies: undefined,
        },
      ],
      guideBuiltAt: null,
    },
  });
});

test("a changed companion has a finding in an unchanged file checked again", async () => {
  const quiet = await carry({});
  const checked = await carry({ companionChanged: true });
  assert.notEqual(checked.extras.carryPrompt, quiet.extras.carryPrompt);
  assert.match(checked.extras.carryPrompt ?? "", /on-same/);
});

test("a rebuilt guide starts a whole round fresh and keeps carrying in an incremental one", async () => {
  const fresh = await carry({ scope: "whole-pr", guideRebuilt: true });
  assert.equal(fresh.carryPrevious, null);
  assert.deepEqual(Object.keys(fresh.extras), [
    "catchesUp",
    "signal",
    "prefetched",
    "mcpForkRule",
  ]);
  const incremental = await carry({ guideRebuilt: true });
  assert.equal(incremental.carryPrevious?.findings.length, 1);
  const imported = await carry({ guideRebuilt: true, imported: true });
  assert.equal(imported.extras.unchangedPaths, undefined);
  assert.deepEqual(names(imported.extras.resend), PATHS.slice(1));
});

test("unreadable review threads are logged and the findings are carried without replies", async () => {
  const result = await carry({}, () => Promise.reject(new Error("502")));
  assert.deepEqual(result.logs, [
    "warn could not read the review threads: Error: 502",
  ]);
  assert.equal(result.carryPrevious?.findings[0]?.replies, undefined);
  assert.match(result.extras.carryPrompt ?? "", /on-same/);
});
