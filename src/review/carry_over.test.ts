import {
  buildCarryPromptSection,
  findingsMarkdownForParse,
  guideRebuiltSince,
  incrementalDiffPaths,
  parsePreviousVerdicts,
  resolveCarryOutcomes,
  type CarryItem,
  type StoredFinding,
  withoutWithdrawn,
} from "./carry_over.ts";
import type { Revision } from "./revision.ts";
import {
  diffFileFromRevision,
  planDiff,
  renderSection,
} from "../pr/diff_plan.ts";
import { pathsSeenInRound, visiblePathsToSave } from "./visible_paths.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

test("carry_over: parse previous verdict lines", () => {
  const text = `## Findings
- something

## Previous findings
- F1: closed
- F2: open src/app.ts:4-6
`;
  const verdicts = parsePreviousVerdicts(text);
  if (verdicts.length !== 2 || verdicts[0].state !== "closed") {
    throw new Error(JSON.stringify(verdicts));
  }
  if (verdicts[1].path !== "src/app.ts" || verdicts[1].from !== 4) {
    throw new Error(JSON.stringify(verdicts[1]));
  }
});

test("carry_over: strip previous findings before parse", () => {
  const md = "## Findings\n- [P2] bug\n\n## Previous findings\n- F1: closed\n";
  const cut = findingsMarkdownForParse(md);
  if (cut.includes("Previous findings")) {
    throw new Error("section should be removed for parsing");
  }
});

test("guideRebuiltSince: a newer guide build invalidates carry-over", () => {
  if (!guideRebuiltSince("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z")) {
    throw new Error("a newer guide build must count as rebuilt");
  }
  if (guideRebuiltSince("2026-02-01T00:00:00Z", "2026-01-01T00:00:00Z")) {
    throw new Error("an older guide build is not a rebuild");
  }
  if (guideRebuiltSince("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")) {
    throw new Error("the same build is not a rebuild");
  }
});

test("guideRebuiltSince: silence is not a rebuild", () => {
  // No current build time at all: nothing to compare, so carry-over stays.
  if (guideRebuiltSince("2026-01-01T00:00:00Z", null)) {
    throw new Error("a missing current build must not force fresh");
  }
  // A previous snapshot with no recorded build time is treated as stale, so
  // the first run after this change re-scans once instead of trusting old verdicts.
  if (!guideRebuiltSince(null, "2026-01-01T00:00:00Z")) {
    throw new Error("a previous record without a build time must force fresh");
  }
  if (guideRebuiltSince(null, null)) {
    throw new Error("nothing known on either side is not a rebuild");
  }
});

test("guideRebuiltSince: an unparseable timestamp falls back to inequality", () => {
  if (!guideRebuiltSince("not-a-date", "2026-01-01T00:00:00Z")) {
    throw new Error("different unparseable stamps must count as changed");
  }
  if (guideRebuiltSince("not-a-date", "not-a-date")) {
    throw new Error("identical unparseable stamps are not a change");
  }
});

function finding(overrides: Partial<StoredFinding> = {}): StoredFinding {
  return {
    id: "f1",
    path: "src/a.ts",
    lineFrom: 4,
    lineTo: 4,
    title: "the helper ignores its argument",
    bodyMd: "It never reads the value.",
    anchorText: "const x = 1",
    severity: "P2",
    firstSeenReviewId: null,
    ...overrides,
  };
}

function revisionWith(path: string, patch: string): Revision {
  return {
    files: [
      {
        path,
        previousPath: null,
        status: "modified",
        binary: false,
        additions: 1,
        deletions: 1,
        patch,
      },
    ],
    title: "t",
    description: "",
    baseLabel: "main",
    producer: "local",
  };
}

test("buildCarryPromptSection: asks for a fresh scan as well as the verdicts", () => {
  const item: CarryItem = {
    id: "f1",
    finding: finding(),
    class: "verify_present",
    targetPath: "src/a.ts",
    lineFrom: 4,
    lineTo: 4,
  };
  const section = buildCarryPromptSection(
    [item],
    revisionWith("src/a.ts", "@@ -1 +1 @@\n-const x = 0\n+const x = 1"),
  );
  // The fix: the prompt must say the whole diff is still scanned, not just
  // that the previous finding is re-checked.
  if (!/Scan the DIFF from scratch/i.test(section)) {
    throw new Error(`no fresh-scan instruction:\n${section}`);
  }
  if (!/two separate jobs/i.test(section)) {
    throw new Error(`jobs are not separated:\n${section}`);
  }
  // And the verdict contract must survive the rewrite.
  if (!/## Previous findings/.test(section) || !/- F1: open/.test(section)) {
    throw new Error(`verdict contract changed:\n${section}`);
  }
  if (!section.includes("F1 · still present in changed code")) {
    throw new Error(`verify entry missing:\n${section}`);
  }
});

test("buildCarryPromptSection: no carry items means no section", () => {
  const section = buildCarryPromptSection([], revisionWith("src/a.ts", ""));
  if (section !== "") throw new Error(`expected empty, got:\n${section}`);
});

function twoFiles(): Revision {
  const base = revisionWith("src/a.ts", "@@ -1 +1 @@\n-a\n+b");
  return {
    ...base,
    files: [
      ...base.files,
      { ...base.files[0]!, path: "src/z.ts", patch: "@@ -1 +1 @@\n-y\n+z" },
    ],
  };
}

test("incrementalDiffPaths: an unchanged file outside the seen set is sent again", () => {
  const current = twoFiles();
  // Last round dropped src/z.ts: same patch, but the model never received it.
  const { changed, unchanged } = incrementalDiffPaths(
    current,
    current.files,
    new Set(["src/a.ts"]),
  );
  if (JSON.stringify(unchanged) !== JSON.stringify(["src/a.ts"])) {
    throw new Error(`unchanged: ${JSON.stringify(unchanged)}`);
  }
  if (changed.map((file) => file.path).join() !== "src/z.ts") {
    throw new Error(`changed: ${changed.map((file) => file.path).join()}`);
  }
});

test("incrementalDiffPaths: a seen file with a new patch is still sent", () => {
  const current = twoFiles();
  const previous = current.files.map((file) =>
    file.path === "src/a.ts" ? { ...file, patch: "@@ -1 +1 @@\n-a\n+c" } : file,
  );
  const { unchanged } = incrementalDiffPaths(
    current,
    previous,
    new Set(["src/a.ts", "src/z.ts"]),
  );
  if (JSON.stringify(unchanged) !== JSON.stringify(["src/z.ts"])) {
    throw new Error(`unchanged: ${JSON.stringify(unchanged)}`);
  }
});

/** One round as the reviewer runs it: plan the changed files under `max`,
 * and return the seen paths a flow saves (`visiblePathsToSave`). */
function round(
  revision: Revision,
  previousSeen: Set<string> | null,
  max: number,
): { sent: string[]; dropped: string[]; seen: Set<string> } {
  const { changed, unchanged } = incrementalDiffPaths(
    revision,
    previousSeen ? revision.files : null,
    previousSeen ?? new Set(),
  );
  const planned = planDiff(
    changed.map((file) => diffFileFromRevision(file, revision.producer)),
    max,
  );
  return {
    sent: planned
      .filter((file) => file.state !== "dropped")
      .map((file) => file.path),
    dropped: planned
      .filter((file) => file.state === "dropped")
      .map((file) => file.path),
    seen: visiblePathsToSave(
      previousSeen,
      unchanged,
      pathsSeenInRound(planned),
    ),
  };
}

test("the seen set carries forward through the real plan: a dropped file is covered next round and then stays covered", () => {
  const body = Array.from(
    { length: 40 },
    (_, i) => `+line ${i} ${"x".repeat(40)}`,
  );
  const base = revisionWith("src/a.ts", "");
  const revision: Revision = {
    ...base,
    files: ["src/a.ts", "src/b.ts", "src/c.ts"].map((path) => ({
      ...base.files[0]!,
      path,
      additions: 40,
      deletions: 0,
      patch: `@@ -0,0 +1,40 @@\n${body.join("\n")}`,
    })),
  };
  // Room for two files and the NOT SHOWN list, not three.
  const section = renderSection(
    { ...diffFileFromRevision(revision.files[0]!, "local"), state: "full" },
    { tools: true },
  ).length;
  const max = 2 * section + 2 + 600;
  const one = round(revision, null, max);
  if (one.dropped.join() !== "src/c.ts") {
    throw new Error(`round 1 dropped ${one.dropped.join()}`);
  }
  if (one.seen.has("src/c.ts")) throw new Error("a dropped file is not seen");
  const two = round(revision, one.seen, max);
  if (two.sent.join() !== "src/c.ts" || two.dropped.length !== 0) {
    throw new Error(`round 2 sent ${two.sent.join()}`);
  }
  if (two.seen.size !== 3) throw new Error(`round 2 seen ${[...two.seen]}`);
  const three = round(revision, two.seen, max);
  if (three.sent.length !== 0) {
    throw new Error(`round 3 has nothing new: ${three.sent.join()}`);
  }
});

test("a withdrawn finding blocks a repeat only while its lines are unchanged", () => {
  const withdrawn = [
    { path: "src/app.ts", lineFrom: 2, anchorText: "  if (ready) run()" },
  ];
  const again = { path: "src/app.ts", from: 2, to: 2 };
  const elsewhere = { path: "src/app.ts", from: 9, to: 9 };
  const same = revisionWith(
    "src/app.ts",
    "@@ -1,2 +1,3 @@\n start()\n+  if (ready) run()\n+  stop()",
  );
  const kept = withoutWithdrawn([again, elsewhere], withdrawn, same);
  if (kept.dropped.length !== 1 || kept.dropped[0] !== again) {
    throw new Error(`unchanged lines: dropped ${JSON.stringify(kept.dropped)}`);
  }
  // Moved down one line by an edit above: still the same lines, still blocked.
  const moved = revisionWith(
    "src/app.ts",
    "@@ -1,2 +1,4 @@\n start()\n+  log()\n+  if (ready) run()\n+  stop()",
  );
  const shifted = withoutWithdrawn(
    [{ path: "src/app.ts", from: 3, to: 3 }],
    withdrawn,
    moved,
  );
  if (shifted.dropped.length !== 1) {
    throw new Error("a repeat on the moved line was not blocked");
  }
  // The lines changed: the finding can be raised again.
  const changed = revisionWith(
    "src/app.ts",
    "@@ -1,2 +1,3 @@\n start()\n+  if (ready && safe) run()\n+  stop()",
  );
  const raised = withoutWithdrawn([again], withdrawn, changed);
  if (raised.kept.length !== 1) {
    throw new Error("a finding on changed lines was blocked");
  }
});

test("resolveCarryOutcomes: every row, its fields and its order for each class", () => {
  const file = (path: string, patch: string) => ({
    path,
    previousPath: null,
    status: "modified" as const,
    binary: false,
    additions: 1,
    deletions: 0,
    patch,
  });
  const current: Revision = {
    files: [
      file("src/same.ts", "@@ -1,1 +5,2 @@\n+const moved = compute()\n+tail()"),
      file("src/changed.ts", "@@ -1,1 +1,3 @@\n+alpha()\n+beta()\n+gamma()"),
    ],
    title: "",
    description: "",
    baseLabel: "main",
    producer: "local",
  };
  const item = (
    id: string,
    klass: CarryItem["class"],
    path: string | null,
    line: number,
    anchorText: string | null = null,
  ): CarryItem => ({
    id,
    class: klass,
    targetPath: path,
    lineFrom: line,
    lineTo: line,
    finding: {
      id,
      path,
      lineFrom: line || null,
      lineTo: line || null,
      title: `title ${id}`,
      bodyMd: `body ${id}`,
      anchorText,
      severity: "P1",
      firstSeenReviewId: `review ${id}`,
    },
  });
  const referenced = item("open", "verify_present", "src/changed.ts", 3);
  referenced.finding.references = [];
  const items = [
    item("reverted", "file_reverted", "src/gone.ts", 2, "+old"),
    item("removed", "file_removed", "src/removed.ts", 4),
    item("hidden", "unverifiable", "src/changed.ts", 2, "+stale"),
    item("same", "unchanged", "src/same.ts", 1, "const moved = compute()"),
    item("closed", "verify_present", "src/changed.ts", 1, "+kept"),
    referenced,
    item("filewide", "verify_unlocated", "src/changed.ts", 0),
  ];
  // F1 is "same": reverted, removed and unverifiable items take no prompt id.
  const verdicts = parsePreviousVerdicts(
    "## Previous findings\n- F2: closed\n- F3: open src/changed.ts:2\n",
  );
  const added = (path: string, from: number, excerpt: string) => ({
    path,
    from,
    to: from,
    heading: "",
    excerpt,
  });
  const rows = resolveCarryOutcomes(items, current, new Set(), verdicts, [
    added("src/changed.ts", 2, "rewritten"),
    added("src/changed.ts", 1, "beside a closed one"),
    added("src/new.ts", 0, "file-level"),
  ]);

  const carried = (
    id: string,
    state: string,
    path: string,
    line: number | null,
    anchorText: string | null,
  ) => ({
    state,
    path,
    lineFrom: line,
    lineTo: line,
    title: `title ${id}`,
    bodyMd: `body ${id}`,
    anchorText,
    severity: "P1",
    carriedFromId: id,
    firstSeenReviewId: `review ${id}`,
  });
  const fresh = (path: string, line: number | null, bodyMd: string) => ({
    state: "new",
    path,
    lineFrom: line,
    lineTo: line,
    title: path,
    bodyMd,
    anchorText: null,
    severity: "P2",
    carriedFromId: null,
    firstSeenReviewId: null,
    referenceIds: [],
  });
  assert.deepStrictEqual(
    rows.map(({ id: _id, ...row }) => row),
    [
      {
        ...carried("reverted", "closed", "src/gone.ts", 2, "+old"),
        closeReason: "file_reverted",
      },
      {
        ...carried("removed", "closed", "src/removed.ts", 4, null),
        closeReason: "fixed",
      },
      {
        ...carried("hidden", "open", "src/changed.ts", 2, "beta()"),
        title: "src/changed.ts",
        bodyMd: "rewritten",
        references: undefined,
        referenceIds: [],
      },
      carried("same", "open", "src/same.ts", 5, "const moved = compute()"),
      carried("closed", "closed", "src/changed.ts", 1, "+kept"),
      {
        ...carried("open", "open", "src/changed.ts", 2, "beta()"),
        references: [],
      },
      carried("filewide", "open", "src/changed.ts", null, null),
      fresh("src/changed.ts", 1, "beside a closed one"),
      fresh("src/new.ts", null, "file-level"),
    ],
  );
});

test("resolveCarryOutcomes: a carried item with no file, no anchor match or a verdict range keeps its fallbacks", () => {
  const current: Revision = {
    files: [
      {
        path: "src/a.ts",
        previousPath: null,
        status: "modified",
        binary: false,
        additions: 3,
        deletions: 0,
        patch: "@@ -1,1 +1,3 @@\n+alpha()\n+beta()\n+gamma()",
      },
    ],
    title: "",
    description: "",
    baseLabel: "main",
    producer: "local",
  };
  const item = (
    id: string,
    klass: CarryItem["class"],
    targetPath: string | null,
  ): CarryItem => ({
    id,
    class: klass,
    targetPath,
    lineFrom: 7,
    lineTo: 8,
    finding: finding({
      id,
      path: "src/old.ts",
      lineFrom: 7,
      lineTo: 8,
      anchorText: "not in the patch",
    }),
  });
  const verdicts = parsePreviousVerdicts(
    [
      "## Previous findings",
      "- F1: open src/a.ts:1-2",
      "- F2: open src/other.ts:2",
      "- F3: closed",
    ].join("\n"),
  );
  const rows = resolveCarryOutcomes(
    [
      item("range", "unchanged", "src/a.ts"),
      item("elsewhere", "verify_present", "src/missing.ts"),
      item("unmoved", "verify_companion_changed", "src/a.ts"),
      item("untargeted", "unverifiable", null),
      item("missing", "unchanged", "src/missing.ts"),
    ],
    current,
    new Set(),
    verdicts,
    [],
  );
  assert.deepStrictEqual(
    rows.map((row) => [
      row.carriedFromId,
      row.state,
      row.path,
      row.lineFrom,
      row.lineTo,
      row.anchorText,
    ]),
    [
      ["range", "open", "src/a.ts", 1, 2, "alpha()\nbeta()"],
      ["elsewhere", "open", "src/other.ts", 2, 2, "not in the patch"],
      // The relocated lines are outside the patch, so there is no anchor.
      ["unmoved", "closed", "src/a.ts", 7, 8, null],
      ["untargeted", "open", "src/old.ts", 7, 8, "not in the patch"],
      ["missing", "open", "src/missing.ts", 7, 8, "not in the patch"],
    ],
  );
  assert.ok(rows.every((row) => !("closeReason" in row)));
});
