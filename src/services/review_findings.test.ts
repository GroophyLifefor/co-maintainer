/** What one round's answer leaves in the findings table. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CarryPrevious } from "../review/carry_over.ts";
import type { Revision, RevisionFile } from "../review/revision.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import {
  insertFinding,
  listFindingsForReview,
  setFindingPosted,
} from "../store/findings.ts";
import { insertReview } from "../store/reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { storeRoundFindings } from "./review_findings.ts";

isolateTestFile();

const REPO = "acme/widgets";

async function withDb(fn: () => void): Promise<void> {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    for (const [id, round] of [
      ["first", 1],
      ["second", 2],
    ] as const) {
      insertReview({
        id,
        repo: REPO,
        prNumber: 7,
        jobId: `job-${id}`,
        headSha: id,
        baseSha: "base",
        scope: "whole-pr",
        model: "fake",
        round,
      });
    }
    fn();
  } finally {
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

function file(path: string, ...added: string[]): RevisionFile {
  return {
    path,
    previousPath: null,
    status: "added",
    binary: false,
    additions: added.length,
    deletions: 0,
    patch: [`@@ -0,0 +1,${added.length} @@`, ...added.map((l) => `+${l}`)].join(
      "\n",
    ),
  };
}

function revision(...files: RevisionFile[]): Revision {
  return {
    files,
    title: "change",
    description: "",
    baseLabel: "origin/main",
    producer: "github",
  };
}

function answer(
  text: string,
  visiblePaths: string[],
  failure?: "invalid_json",
): Parameters<typeof storeRoundFindings>[0]["response"] {
  return {
    text,
    visiblePaths,
    guideBuiltAt: null,
    referenceContext: { rules: null, codebase: "" },
    ...(failure ? { failure } : {}),
  } as unknown as Parameters<typeof storeRoundFindings>[0]["response"];
}

function finding(path: string, line: number): string {
  return `### [P1 · blocking] \`${path}\`\nLocation: \`${path}:${line}\`\nThe value is not checked.\n`;
}

function earlier(id: string, path: string, anchorText: string): void {
  insertFinding({
    id,
    reviewId: "first",
    severity: "P1",
    path,
    lineFrom: 1,
    lineTo: 1,
    title: id,
    bodyMd: `${id} body`,
    anchorText,
  });
  setFindingPosted(id, `comment-${id}`);
}

function carried(...ids: string[]): CarryPrevious {
  return {
    files: ids.map((id) => file(`src/${id}.ts`, "const before = 1")),
    visiblePaths: new Set(ids.map((id) => `src/${id}.ts`)),
    findings: ids.map((id) => ({
      id,
      path: `src/${id}.ts`,
      lineFrom: 1,
      lineTo: 1,
      title: id,
      bodyMd: `${id} body`,
      anchorText: "const before = 1",
      severity: "P1",
      firstSeenReviewId: "first",
    })),
    guideBuiltAt: null,
  };
}

const round = {
  repo: REPO,
  prNumber: 7,
  reviewId: "second",
  subjectRevision: {
    review_id: "first",
  } as Parameters<typeof storeRoundFindings>[0]["subjectRevision"],
  companionChanged: false,
  log: () => {},
};

test("a fresh round stores a new finding and ties a repeat to the earlier one", async () => {
  await withDb(() => {
    earlier("a", "src/a.ts", "const a = 1");
    const result = storeRoundFindings({
      ...round,
      response: answer(
        `## Findings\n${finding("src/a.ts", 1)}\n${finding("src/b.ts", 1)}`,
        ["src/a.ts", "src/b.ts"],
      ),
      revision: revision(
        file("src/a.ts", "const a = 1"),
        file("src/b.ts", "const b = 2"),
      ),
      carryPrevious: null,
    });
    assert.equal(result.totalFindings, 2);
    assert.equal(result.openCount, 0);
    assert.equal(result.closedCount, 0);
    assert.equal(result.unreadable, false);
    const rows = listFindingsForReview("second");
    const repeat = rows.find((row) => row.path === "src/a.ts")!;
    assert.equal(repeat.first_seen_review_id, "first");
    assert.equal(repeat.thread_comment_id, "comment-a");
    const added = rows.find((row) => row.path === "src/b.ts")!;
    assert.equal(added.first_seen_review_id, null);
    assert.equal(added.thread_comment_id, null);
    assert.equal(added.anchor_text, "const b = 2");
    assert.equal(added.state, "new");
  });
});

test("a carry-over round closes one carried finding and keeps the other open", async () => {
  await withDb(() => {
    earlier("a", "src/a.ts", "const before = 1");
    earlier("b", "src/b.ts", "const before = 1");
    const result = storeRoundFindings({
      ...round,
      response: answer(
        "## Findings\nNo actionable findings.\n\n## Previous findings\n- F1: closed\n- F2: open\n",
        ["src/a.ts", "src/b.ts"],
      ),
      revision: revision(
        file("src/a.ts", "const after = 2"),
        file("src/b.ts", "const after = 2"),
      ),
      carryPrevious: carried("a", "b"),
    });
    assert.equal(result.totalFindings, 2);
    assert.equal(result.openCount, 1);
    assert.equal(result.closedCount, 1);
    const rows = listFindingsForReview("second");
    const closed = rows.find((row) => row.carried_from_finding_id === "a")!;
    assert.equal(closed.state, "closed");
    assert.equal(closed.thread_comment_id, null);
    const open = rows.find((row) => row.carried_from_finding_id === "b")!;
    assert.equal(open.state, "open");
    assert.equal(open.thread_comment_id, "comment-b");
    assert.equal(open.first_seen_review_id, "first");
  });
});

test("an unreadable answer carries nothing", async () => {
  await withDb(() => {
    earlier("a", "src/a.ts", "const before = 1");
    const result = storeRoundFindings({
      ...round,
      response: answer("", ["src/a.ts"], "invalid_json"),
      revision: revision(file("src/a.ts", "const after = 2")),
      carryPrevious: carried("a"),
    });
    assert.equal(result.unreadable, true);
    assert.equal(result.totalFindings, 0);
    assert.equal(result.openCount, 0);
    assert.equal(result.closedCount, 0);
    assert.deepEqual(listFindingsForReview("second"), []);
  });
});
