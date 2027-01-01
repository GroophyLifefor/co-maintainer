import type { ParsedFinding, Span } from "../pr/findings.ts";
import type { ResolvedReference } from "./references.ts";
import { sameFileFinding, spansOverlap } from "../pr/rounds.ts";
import { rightLines } from "../pr/hunks.ts";
import {
  normalizeAnchor,
  normalizePath,
  revisionFilesEquivalent,
  resolvePathAfterRename,
  type Revision,
  type RevisionFile,
} from "./revision.ts";

export type StoredFinding = {
  id: string;
  path: string | null;
  lineFrom: number | null;
  lineTo: number | null;
  title: string;
  bodyMd: string;
  anchorText: string | null;
  severity: string;
  firstSeenReviewId: string | null;
  /** What maintainers wrote on the finding's inline thread, oldest first. */
  replies?: string[];
  /** What the finding rested on when it was first found. */
  references?: ResolvedReference[];
};

export type CarryPrevious = {
  files: RevisionFile[];
  visiblePaths: Set<string>;
  findings: StoredFinding[];
  guideBuiltAt: string | null;
};

export type CarryClass =
  | "file_reverted"
  | "file_removed"
  | "unverifiable"
  | "verify_guide_changed"
  | "unchanged"
  | "verify_companion_changed"
  | "verify_present"
  | "verify_likely_fixed"
  | "verify_unlocated";

export type CarryItem = {
  id: string;
  finding: StoredFinding;
  class: CarryClass;
  targetPath: string | null;
  lineFrom: number;
  lineTo: number;
};

export type ResolvedFinding = {
  id: string;
  state: "new" | "open" | "closed";
  closeReason?: "fixed" | "file_reverted";
  path: string | null;
  lineFrom: number | null;
  lineTo: number | null;
  title: string;
  bodyMd: string;
  anchorText: string | null;
  severity: string;
  carriedFromId: string | null;
  firstSeenReviewId: string | null;
  /** A carried finding keeps what it rested on. */
  references?: ResolvedReference[];
  /** A new or rewritten finding: the ids the answer named, resolved by the
   * caller against `RULES.json`. */
  referenceIds?: string[];
};

/** Drops a new finding that repeats one the bot withdrew. A withdrawn finding
 * blocks only while its lines are unchanged: its anchor text is found again in
 * the file's patch, and the new finding overlaps where it now sits. Once those
 * lines change, the finding can be raised again. */
export function withoutWithdrawn<T extends Span>(
  parsed: T[],
  withdrawn: Pick<StoredFinding, "path" | "lineFrom" | "anchorText">[],
  revision: Revision,
): { kept: T[]; dropped: T[] } {
  const spots: Span[] = [];
  for (const item of withdrawn) {
    if (!item.path || !item.anchorText) continue;
    const file = revision.files.find(
      (candidate) =>
        normalizePath(candidate.path) === normalizePath(item.path!),
    );
    if (!file?.patch) continue;
    const spot = relocate(item.anchorText, item.lineFrom ?? 1, file.patch);
    if (spot) spots.push({ path: file.path, from: spot.from, to: spot.to });
  }
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const finding of parsed) {
    if (spots.some((spot) => spansOverlap(spot, finding)))
      dropped.push(finding);
    else kept.push(finding);
  }
  return { kept, dropped };
}

export function anchorTextFromPatch(
  patch: string,
  from: number,
  to: number,
): string | null {
  const lines = rightLines(patch);
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  const picked: string[] = [];
  for (let line = low; line <= high; line++) {
    const text = lines.get(line);
    if (text === undefined) return null;
    picked.push(text.replace(/\r$/, "").trimEnd());
  }
  return picked.length ? picked.join("\n") : null;
}

function anchorInPatch(anchor: string | null, patch: string): boolean {
  if (!anchor) return false;
  const want = normalizeAnchor(anchor).split("\n");
  const numbered = [...rightLines(patch).entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i <= numbered.length - want.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) {
      if (normalizeAnchor(numbered[i + j][1]) !== want[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function relocate(
  anchorText: string | null,
  oldFrom: number,
  patch: string,
): { from: number; to: number } | null {
  if (!anchorText) return null;
  const want = normalizeAnchor(anchorText).split("\n");
  if (want.length === 0) return null;
  const numbered = [...rightLines(patch).entries()].sort((a, b) => a[0] - b[0]);
  const matches: { from: number; to: number; distance: number }[] = [];
  for (let i = 0; i <= numbered.length - want.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) {
      if (normalizeAnchor(numbered[i + j][1]) !== want[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const from = numbered[i][0];
    const to = numbered[i + want.length - 1][0];
    matches.push({
      from,
      to,
      distance: Math.abs(from - oldFrom),
    });
  }
  if (matches.length === 0) return null;
  if (want.length === 1 && want[0].length < 12 && matches.length > 1) {
    return null;
  }
  matches.sort((a, b) => a.distance - b.distance || a.from - b.from);
  const best = matches[0];
  return { from: best.from, to: best.to };
}

function guideChanged(
  previous: CarryPrevious,
  currentGuideBuiltAt: string | null,
): boolean {
  return (previous.guideBuiltAt ?? "") !== (currentGuideBuiltAt ?? "");
}

/** A guide rebuilt after the previous review invalidates that
 * review's verdicts, its "unchanged" suppression and its open findings, they
 * were all judged against the old rules. Such a run starts fresh instead:
 * every file is scanned again and old findings are no longer carried over.
 *
 * `previousBuiltAt` is the guide's own build time as of that review. A
 * previous review that never recorded one (a snapshot written by an older version)
 * counts as rebuilt too: re-scanning once is cheaper than letting a stale
 * verdict mask a new violation. With no current time there is nothing to
 * compare, so nothing is treated as rebuilt. */
export function guideRebuiltSince(
  previousBuiltAt: string | null,
  currentBuiltAt: string | null,
): boolean {
  if (!currentBuiltAt) return false;
  if (!previousBuiltAt) return true;
  const before = Date.parse(previousBuiltAt);
  const after = Date.parse(currentBuiltAt);
  if (!Number.isFinite(before) || !Number.isFinite(after)) {
    return previousBuiltAt !== currentBuiltAt;
  }
  return after > before;
}

export function classifyCarryItems(
  previous: CarryPrevious,
  current: Revision,
  visiblePaths: Set<string>,
  currentGuideBuiltAt: string | null,
): CarryItem[] {
  const currentByPath = new Map(
    current.files.map((file) => [normalizePath(file.path), file]),
  );
  const items: CarryItem[] = [];
  for (const finding of previous.findings) {
    const targetPath = finding.path
      ? resolvePathAfterRename(current, finding.path)
      : null;
    const file = targetPath
      ? currentByPath.get(normalizePath(targetPath))
      : undefined;
    const lineFrom = finding.lineFrom ?? 0;
    const lineTo = finding.lineTo ?? lineFrom;
    let klass: CarryClass = "verify_unlocated";
    const prevFile = finding.path
      ? previous.files.find(
          (f) => normalizePath(f.path) === normalizePath(finding.path!),
        )
      : undefined;
    const sameBody = Boolean(
      prevFile && file && revisionFilesEquivalent(prevFile, file),
    );

    if (!finding.path) {
      klass = "unverifiable";
    } else if (!targetPath || !file) {
      klass = "file_reverted";
    } else if (file.status === "removed") {
      klass = "file_removed";
    } else if (
      finding.path &&
      !previous.visiblePaths.has(normalizePath(finding.path))
    ) {
      klass = "unverifiable";
    } else if (sameBody) {
      klass = "unchanged";
    } else if (!visiblePaths.has(normalizePath(file.path))) {
      klass = "unverifiable";
    } else if (guideChanged(previous, currentGuideBuiltAt)) {
      klass = "verify_guide_changed";
    } else {
      if (anchorInPatch(finding.anchorText, file.patch)) {
        klass = "verify_present";
      } else if (
        finding.anchorText &&
        finding.anchorText
          .split("\n")
          .every((line) => line.trim().startsWith("+"))
      ) {
        klass = "verify_likely_fixed";
      } else {
        klass = "verify_unlocated";
      }
    }

    items.push({
      id: finding.id,
      finding,
      class: klass,
      targetPath,
      lineFrom,
      lineTo,
    });
  }
  return items;
}

/** The finding's file is the same as last round, so its lines are found again
 * by the anchor text. */
function sameFile(klass: CarryClass): boolean {
  return klass === "unchanged" || klass === "verify_companion_changed";
}

const VERIFY_HINT: Record<CarryClass, string> = {
  file_reverted: "",
  file_removed: "",
  unverifiable: "",
  verify_guide_changed: "review guide was rebuilt",
  unchanged:
    "file unchanged since the last review, the fix may be in another file",
  verify_companion_changed:
    "file unchanged since the last review, but a companion repository changed",
  verify_present: "still present in changed code",
  verify_likely_fixed: "anchored code no longer found",
  verify_unlocated: "could not locate",
};

export function buildCarryPromptSection(
  items: CarryItem[],
  current: Revision,
): string {
  const verify: string[] = [];
  let index = 0;
  for (const item of items) {
    if (
      item.class === "file_reverted" ||
      item.class === "file_removed" ||
      item.class === "unverifiable"
    ) {
      continue;
    }
    index++;
    const label = `F${index}`;
    (item as CarryItem & { promptId?: string }).promptId = label;
    let from = item.lineFrom;
    let to = item.lineTo;
    if (sameFile(item.class)) {
      const file = current.files.find(
        (f) => normalizePath(f.path) === normalizePath(item.targetPath ?? ""),
      );
      const relocated = file
        ? relocate(item.finding.anchorText, item.lineFrom, file.patch)
        : null;
      from = relocated?.from ?? from;
      to = relocated?.to ?? to;
    }
    const lines = from > 0 ? `:${from}${to !== from ? `-${to}` : ""}` : "";
    const loc = item.targetPath ? `${item.targetPath}${lines}` : "";
    const body = item.finding.bodyMd.slice(0, 600);
    verify.push(
      `${label} · ${VERIFY_HINT[item.class]} · ${loc}\n${item.finding.title}\n${body}${repliesBlock(item.finding.replies)}`,
    );
  }
  if (verify.length === 0) return "";
  const lines = [
    "PREVIOUS FINDINGS (this run has two separate jobs):",
    "1. Scan the DIFF from scratch for every actionable violation under the",
    "   current review guide, exactly as a first review would. Do not let the",
    "   list below shorten or replace that scan. A changed file can contain a",
    "   new finding even when a previous finding already covers its location.",
    "2. For each entry under VERIFY, decide whether the code in the DIFF still",
    "   has that problem. An entry whose file is unchanged stays open unless",
    "   the DIFF fixes it in another file. A maintainer reply that shows the",
    "   finding is wrong is a reason to close it, an unexplained objection is",
    "   not. Report every decision in a final section headed",
    '   exactly "## Previous findings", one line per id, exactly as',
    '   "- F1: open path:from-to" or "- F1: closed".',
    'Do not repeat an open previous finding under "## Findings". Report there',
    "only findings from job 1 that are not already covered below.",
    "",
  ];
  lines.push("VERIFY:", verify.join("\n\n"), "");
  return lines.join("\n");
}

/** At most the last three replies, 1000 characters each. */
function repliesBlock(replies: string[] | undefined): string {
  if (!replies?.length) return "";
  const quoted = replies
    .slice(-3)
    .map((reply) => `> ${reply.slice(0, 1000).replace(/\n/g, "\n> ")}`);
  return `\nMaintainer replies on this finding:\n${quoted.join("\n\n")}`;
}

export type PreviousVerdict = {
  id: string;
  state: "open" | "closed";
  path?: string;
  from?: number;
  to?: number;
};

export function parsePreviousVerdicts(markdown: string): PreviousVerdict[] {
  const heading = markdown.search(/^## Previous findings\b/im);
  if (heading === -1) return [];
  const section = markdown.slice(heading);
  const verdicts: PreviousVerdict[] = [];
  const lineRe =
    /^-\s*(F\d+)\s*:\s*(open|closed)(?:\s+([^:\s]+):(\d+)(?:-(\d+))?)?\s*$/im;
  for (const line of section.split("\n")) {
    const match = lineRe.exec(line.trim());
    if (!match) continue;
    verdicts.push({
      id: match[1],
      state: match[2].toLowerCase() as "open" | "closed",
      path: match[3],
      from: match[4] ? Number(match[4]) : undefined,
      to: match[5] ? Number(match[5]) : match[4] ? Number(match[4]) : undefined,
    });
  }
  return verdicts;
}

export function findingsMarkdownForParse(markdown: string): string {
  const cut = markdown.search(/^## Previous findings\b/im);
  return cut === -1 ? markdown : markdown.slice(0, cut);
}

/** The `F1`, `F2` ids by finding id, for the items the prompt listed. */
function numberPromptIds(items: CarryItem[]): Map<string, string> {
  const promptIds = new Map<string, string>();
  let seq = 0;
  for (const item of items) {
    if (
      item.class === "file_reverted" ||
      item.class === "file_removed" ||
      item.class === "unverifiable"
    ) {
      continue;
    }
    seq++;
    promptIds.set(item.finding.id, `F${seq}`);
  }
  return promptIds;
}

/** What one round decides about a carried finding. `closeReason` is left out
 * unless the file itself closed the finding. */
type CarriedOutcome = Pick<
  ResolvedFinding,
  "state" | "closeReason" | "path" | "lineFrom" | "lineTo" | "anchorText"
>;

/** Where a carried finding sits in the current revision. */
type CarriedLocation = {
  file: RevisionFile | undefined;
  lineFrom: number;
  lineTo: number;
};

function carriedRow(
  base: StoredFinding,
  outcome: CarriedOutcome,
): ResolvedFinding {
  const { state, closeReason, path, lineFrom, lineTo, anchorText } = outcome;
  return {
    id: crypto.randomUUID(),
    state,
    ...(closeReason ? { closeReason } : {}),
    path,
    lineFrom,
    lineTo,
    title: base.title,
    bodyMd: base.bodyMd,
    anchorText,
    severity: base.severity,
    carriedFromId: base.id,
    ...(base.references ? { references: base.references } : {}),
    firstSeenReviewId: base.firstSeenReviewId,
  };
}

/** A closed row stays where the finding was stored. */
function closedRow(
  base: StoredFinding,
  closeReason: "fixed" | "file_reverted",
): ResolvedFinding {
  return carriedRow(base, {
    state: "closed",
    closeReason,
    path: base.path,
    lineFrom: base.lineFrom,
    lineTo: base.lineTo,
    anchorText: base.anchorText,
  });
}

function revertedFileRow(item: CarryItem): ResolvedFinding {
  return closedRow(item.finding, "file_reverted");
}

function removedFileRow(item: CarryItem): ResolvedFinding {
  return closedRow(item.finding, "fixed");
}

/** The item's file now, and its lines. Only a file that is the same as last
 * round has them found again by the anchor text. */
function locateCarriedItem(
  item: CarryItem,
  current: Revision,
): CarriedLocation {
  const file = item.targetPath
    ? current.files.find(
        (f) => normalizePath(f.path) === normalizePath(item.targetPath!),
      )
    : undefined;
  const moved =
    sameFile(item.class) && file
      ? relocate(item.finding.anchorText, item.lineFrom, file.patch)
      : null;
  return {
    file,
    lineFrom: moved?.from ?? item.lineFrom,
    lineTo: moved?.to ?? item.lineTo,
  };
}

/** The model was not asked about it, so it stays open. */
function unverifiableRow(
  item: CarryItem,
  { file, lineFrom, lineTo }: CarriedLocation,
): ResolvedFinding {
  const base = item.finding;
  return carriedRow(base, {
    state: "open",
    path: item.targetPath ?? base.path,
    lineFrom,
    lineTo,
    anchorText: file
      ? anchorTextFromPatch(file.patch, lineFrom, lineTo)
      : base.anchorText,
  });
}

/** The state, place and anchor the verdict leaves the item with. Without a
 * verdict it stays open where it is. */
function verdictOutcome(
  item: CarryItem,
  { file, lineFrom, lineTo }: CarriedLocation,
  verdict: PreviousVerdict | undefined,
): CarriedOutcome {
  const base = item.finding;
  // An unchanged file's anchor is read again at the relocated lines.
  const anchorText =
    file && verdict?.path
      ? anchorTextFromPatch(
          file.patch,
          verdict.from ?? lineFrom,
          verdict.to ?? verdict.from ?? lineTo,
        )
      : sameFile(item.class) && file
        ? anchorTextFromPatch(file.patch, lineFrom, lineTo)
        : base.anchorText;
  return {
    state: verdict?.state ?? "open",
    path: verdict?.path ?? item.targetPath ?? base.path,
    lineFrom: verdict?.from ?? lineFrom,
    lineTo: verdict?.to ?? verdict?.from ?? lineTo,
    anchorText,
  };
}

/** One row per carried item, in order. `openForMerge` holds the rows that are
 * still open, the same objects as in `resolved`. */
function decideCarriedOutcomes(
  items: CarryItem[],
  current: Revision,
  verdictByPromptId: Map<string, PreviousVerdict>,
  promptIds: Map<string, string>,
): { resolved: ResolvedFinding[]; openForMerge: ResolvedFinding[] } {
  const resolved: ResolvedFinding[] = [];
  const openForMerge: ResolvedFinding[] = [];

  for (const item of items) {
    if (item.class === "file_reverted") {
      resolved.push(revertedFileRow(item));
      continue;
    }
    if (item.class === "file_removed") {
      resolved.push(removedFileRow(item));
      continue;
    }

    const location = locateCarriedItem(item, current);
    let row: ResolvedFinding;
    if (item.class === "unverifiable") {
      row = unverifiableRow(item, location);
    } else {
      const promptId = promptIds.get(item.finding.id);
      const verdict = promptId ? verdictByPromptId.get(promptId) : undefined;
      row = carriedRow(item.finding, verdictOutcome(item, location, verdict));
    }
    resolved.push(row);
    if (row.state === "open") openForMerge.push(row);
  }
  return { resolved, openForMerge };
}

/** A new finding that overlaps an open row rewrites that row. Any other is
 * appended to `resolved`. */
function mergeNewFindings(
  parsedNew: ParsedFinding[],
  openForMerge: ResolvedFinding[],
  resolved: ResolvedFinding[],
): void {
  for (const finding of parsedNew) {
    const overlap = openForMerge.find((open) =>
      finding.from <= 0
        ? !open.lineFrom &&
          sameFileFinding(
            { path: finding.path, text: finding.excerpt },
            { path: open.path, text: open.bodyMd },
          )
        : open.path &&
          spansOverlap(
            { path: open.path, from: open.lineFrom ?? 0, to: open.lineTo ?? 0 },
            finding,
          ),
    );
    if (overlap) {
      overlap.bodyMd = finding.excerpt;
      overlap.title = finding.heading || finding.path;
      overlap.lineFrom = finding.from || null;
      overlap.lineTo = finding.to || null;
      // The rewritten text rests on what the new answer named.
      overlap.references = undefined;
      overlap.referenceIds = finding.references ?? [];
      continue;
    }
    resolved.push({
      id: crypto.randomUUID(),
      state: "new",
      path: finding.path,
      lineFrom: finding.from || null,
      lineTo: finding.to || null,
      title: finding.heading || finding.path,
      bodyMd: finding.excerpt,
      anchorText: null,
      severity: finding.severity ?? "P2",
      carriedFromId: null,
      firstSeenReviewId: null,
      referenceIds: finding.references ?? [],
    });
  }
}

function storeFileLevelWithoutLine(
  resolved: ResolvedFinding[],
): ResolvedFinding[] {
  // A file-level finding has no line, which is stored as none, not as 0.
  return resolved.map((row) =>
    row.lineFrom === 0 ? { ...row, lineFrom: null, lineTo: null } : row,
  );
}

export function resolveCarryOutcomes(
  items: CarryItem[],
  current: Revision,
  visiblePaths: Set<string>,
  verdicts: PreviousVerdict[],
  parsedNew: ParsedFinding[],
): ResolvedFinding[] {
  const verdictByPromptId = new Map(verdicts.map((v) => [v.id, v]));
  const promptIds = numberPromptIds(items);
  const { resolved, openForMerge } = decideCarriedOutcomes(
    items,
    current,
    verdictByPromptId,
    promptIds,
  );
  mergeNewFindings(parsedNew, openForMerge, resolved);
  return storeFileLevelWithoutLine(resolved);
}

/** Splits the current files into the ones to send and the ones an earlier
 * round already covered. A file counts as unchanged only when its patch is
 * the same as last round's and it is in last round's seen set: a file that
 * was dropped or withheld then never reached the model, so it is sent again
 * however little it changed. */
export function incrementalDiffPaths(
  current: Revision,
  previousFiles: RevisionFile[] | null,
  seenPaths: Set<string>,
): { changed: RevisionFile[]; unchanged: string[] } {
  if (!previousFiles) {
    return { changed: current.files, unchanged: [] };
  }
  const prevByPath = new Map(
    previousFiles.map((file) => [normalizePath(file.path), file]),
  );
  const seen = new Set([...seenPaths].map(normalizePath));
  const changed: RevisionFile[] = [];
  const unchanged: string[] = [];
  for (const file of current.files) {
    const prev = prevByPath.get(normalizePath(file.path));
    if (
      !prev ||
      !revisionFilesEquivalent(prev, file) ||
      !seen.has(normalizePath(file.path))
    ) {
      changed.push(file);
    } else {
      unchanged.push(file.path);
    }
  }
  return { changed, unchanged };
}
