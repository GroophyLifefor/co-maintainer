/** Pins everything one round's answer leaves behind: the returned result, the
 * log lines and every stored row, in the order the rows were written. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CarryPrevious } from "../review/carry_over.ts";
import type { Revision, RevisionFile } from "../review/revision.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { insertFinding, setFindingPosted } from "../store/findings.ts";
import { insertReview } from "../store/reviews.ts";
import { isolateTestFile } from "../testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  readTextFile,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { storeRoundFindings } from "./review_findings.ts";

isolateTestFile();

type Input = Parameters<typeof storeRoundFindings>[0];

const REPO = "acme/widgets";
const SECRET = `ghp_${"a1B2".repeat(9)}`;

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

const revision: Revision = {
  files: [
    file("src/a.ts", "const a = 1"),
    file("src/b.ts", "const b = 2"),
    file("src/gone.ts", "const withdrawn = true"),
    file("src/same.ts", "const same = 1"),
  ],
  title: "change",
  description: "",
  baseLabel: "origin/main",
  producer: "github",
};

const VISIBLE = revision.files.map((f) => f.path);

function earlier(
  id: string,
  path: string,
  anchorText: string,
  closeReason?: string,
): void {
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
    ...(closeReason ? { state: "closed", closeReason } : {}),
  });
  setFindingPosted(id, `comment-${id}`);
}

function carriedFinding(id: string, path: string, anchorText: string) {
  return {
    id,
    path,
    lineFrom: 1,
    lineTo: 1,
    title: id,
    bodyMd: `${id} body`,
    anchorText,
    severity: "P1",
    firstSeenReviewId: "first",
    references: [{ kind: "codebase" as const, section: "Tests" }],
  };
}

function previous(): CarryPrevious {
  return {
    files: [
      file("src/a.ts", "const before = 1"),
      file("src/b.ts", "const before = 1"),
      file("src/same.ts", "const same = 1"),
    ],
    visiblePaths: new Set(["src/a.ts", "src/b.ts", "src/same.ts"]),
    findings: [
      carriedFinding("a", "src/a.ts", "const before = 1"),
      carriedFinding("b", "src/b.ts", "const b = 2"),
      carriedFinding("same", "src/same.ts", "const same = 1"),
    ],
    guideBuiltAt: null,
  };
}

function found(path: string, line: number, references?: string[]) {
  return {
    path,
    from: line,
    to: line,
    heading: `### [P1 · blocking] \`${path}\``,
    excerpt: `Token ${SECRET} is not checked.`,
    ...(references ? { references } : {}),
  };
}

const response = {
  text: "",
  structured: {
    findings: [
      found("src/a.ts", 1, ["system"]),
      found("src/gone.ts", 1),
      found("src/b.ts", 0),
    ],
    verdicts: [
      { id: "F1", state: "closed" },
      { id: "F2", state: "open" },
      { id: "F3", state: "open" },
    ],
    unreadable: 2,
  },
  visiblePaths: VISIBLE,
  guideBuiltAt: "2026-12-01T00:00:00Z",
  referenceContext: { rules: null, codebase: "## Tests\n" },
  companionFindings: [
    {
      id: "companion",
      severity: "P2",
      title: "In the companion",
      bodyMd: `Key ${SECRET}`,
      referenceIds: ["codebase:Tests"],
    },
  ],
} as unknown as Input["response"];

async function round(input: Partial<Input>): Promise<unknown> {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    for (const [id, number] of [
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
        round: number,
      });
    }
    earlier("a", "src/a.ts", "const a = 1");
    earlier("b", "src/b.ts", "const b = 2");
    earlier("same", "src/same.ts", "const same = 1");
    earlier("w", "src/gone.ts", "const withdrawn = true", "withdrawn");
    const logs: string[] = [];
    const result = storeRoundFindings({
      repo: REPO,
      prNumber: 7,
      reviewId: "second",
      response,
      revision,
      carryPrevious: null,
      subjectRevision: { review_id: "first" } as Input["subjectRevision"],
      companionChanged: false,
      log: (level, message) => logs.push(`${level} ${message}`),
      ...input,
    });
    const rows = getAppDb()
      .prepare<Record<string, unknown>>(
        "SELECT * FROM findings WHERE review_id = 'second' ORDER BY rowid",
      )
      .all()
      .map((row) => {
        const { created_at: _, ...rest } = row;
        if (/^[0-9a-f-]{36}$/.test(String(rest.id))) rest.id = "generated";
        return rest;
      });
    return {
      result: { ...result, visiblePaths: [...result.visiblePaths] },
      logs,
      rows,
    };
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

test("each kind of round leaves the same result, log lines and rows", async () => {
  const actual = {
    fresh: await round({}),
    carried: await round({
      carryPrevious: previous(),
      companionChanged: true,
    }),
    unreadable: await round({
      carryPrevious: previous(),
      response: { ...response, failure: "invalid_json" },
    }),
  };
  const expected = JSON.parse(
    await readTextFile(
      new URL("./fixtures/round_findings.json", import.meta.url),
    ),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
});
