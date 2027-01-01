/** Turns a review's changed files into the DIFF section the model reads, the
 * `read-full-diff` tool, and the coverage the result reports. Pull request,
 * local, remote and push review all call this one function, so the states a
 * file can reach and the warnings they leave are the same everywhere. */
import type { ToolHandler } from "../ai/mermaid_loop.ts";
import { pathsSeenInRound } from "../review/visible_paths.ts";
import {
  coverageWarnings,
  type Coverage,
  type CoverageWarning,
} from "../review/coverage.ts";
import type { AiProvider, AiResponse } from "../types.ts";
import {
  READ_FULL_DIFF_TOOL,
  readFullDiff,
  summarizeDiff,
  type ReadableDiff,
} from "./diff_summary.ts";
import {
  coverageFromPlan,
  dropUntilFits,
  noDiffBlock,
  notShownBlock,
  diffLimitsFrom,
  planDiff,
  renderSection,
  restoreIntoRoom,
  type DiffFile,
  type PlannedFile,
} from "./diff_plan.ts";
import { mapWithLimit } from "../util/map_limit.ts";

export type PreparedDiff = {
  /** The joined file sections, in the order the files came in. */
  sections: string;
  /** The NO DIFF TEXT and NOT SHOWN lists, or `""` when no file is listed. */
  notShown: string;
  /** The whole DIFF section: the sections, then the lists. */
  diff: string;
  /** `read-full-diff`, present when any file can be read with it. */
  tools: ToolHandler[];
  coverage: Coverage;
  warnings: CoverageWarning[];
  /** The files the model received this round. Callers save them through
   * `visiblePathsToSave`, which adds the files skipped as unchanged. */
  seenPaths: string[];
  planned: PlannedFile[];
};

export type PrepareDiffInput = {
  files: DiffFile[];
  /** Files left out because an earlier round saw the same patch. */
  unchangedPaths?: string[];
  /** Whether the next run of this mode sends the files this run dropped,
   * see `coverageWarnings`. */
  catchesUp: boolean;
  /** Whether the review model can call tools. */
  tools: boolean;
  /** The most summary calls in flight at once, `--ai-concurrent`. */
  concurrency: number;
  /** The cap on one `read-full-diff` answer, `null` for none. */
  readDiffMaxChars: number | null;
  /** The repository's DIFF section and per-file limits, see
   * `diffLimitsFrom`. The constants when left out. */
  limits?: { diff: number; filePatch: number };
  /** The low-model provider. Called only when a file is summarized, because
   * building a real provider needs a key a fake-AI run never has. */
  summaryProvider: () => AiProvider;
  usage?: (response: AiResponse) => Promise<void>;
  report: (message: string) => void;
};

/** Summarizes the files the plan marked `summarized`. A file whose summary
 * fails is turned `partial` in `planned` and returned in `failed`. */
async function summarizeFiles(
  input: PrepareDiffInput,
  planned: PlannedFile[],
): Promise<{ summaries: Map<string, string>; failed: string[] }> {
  const summarize = planned.filter((file) => file.state === "summarized");
  const summaries = new Map<string, string>();
  const failed: string[] = [];
  if (summarize.length > 0) {
    // Built inside the try, so a provider that cannot be built fails each
    // summary the same way a failed call does, and the review goes on.
    let provider: AiProvider | undefined;
    await mapWithLimit(summarize, input.concurrency, async (file) => {
      try {
        provider ??= input.summaryProvider();
        const text = await summarizeDiff(
          file.path,
          file.patch,
          provider,
          input.usage,
        );
        if (!text) throw new Error("the summary came back empty");
        summaries.set(file.path, text);
        input.report(
          `summarized large diff · ${file.path} · ${file.changes} changed lines`,
        );
      } catch (error) {
        // One failed summary must not fail the review. The model gets the
        // start of the patch instead, the same as any other long file.
        file.state = "partial";
        failed.push(file.path);
        input.report(
          `summary failed · ${file.path} · ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }
  return { summaries, failed };
}

/** Renders the planned files into the file sections and the lists, dropping
 * and restoring files in `planned` until the real text fits the limit. */
function renderPlanned(
  planned: PlannedFile[],
  summaries: Map<string, string>,
  tools: boolean,
  limits: { diff: number; filePatch: number },
): { sections: string; lists: string } {
  const render = (file: PlannedFile) =>
    renderSection(file, {
      tools,
      summary: summaries.get(file.path),
      filePatchMax: limits.filePatch,
    });
  // The plan counted a fixed size per summary. The real ones, and any file
  // that fell back to partial, may not fit, so check once more. Real
  // summaries can also be shorter, which leaves room for a dropped file.
  // Keyed by state too: a file restored from dropped renders differently
  // from the summary it was measured as.
  const rendered = new Map<string, string>();
  const textOf = (file: PlannedFile) => {
    const key = `${file.state}\0${file.path}`;
    let text = rendered.get(key);
    if (text === undefined) {
      text = render(file);
      rendered.set(key, text);
    }
    return text;
  };
  const sizeOf = (file: PlannedFile) => textOf(file).length;
  dropUntilFits(planned, sizeOf, limits.diff);
  restoreIntoRoom(planned, sizeOf, limits.diff, limits.filePatch);
  const sections = planned
    .filter((file) => file.state !== "dropped" && !file.listed)
    .map(textOf)
    .join("\n\n");
  const lists = [noDiffBlock(planned), notShownBlock(planned, { tools })]
    .filter(Boolean)
    .join("\n\n");
  return { sections, lists };
}

/** What `read-full-diff` knows about each planned file, by path. */
function readableDiffs(planned: PlannedFile[]): Map<string, ReadableDiff> {
  return new Map<string, ReadableDiff>(
    planned.map((file) => [
      file.path,
      { state: file.state, patch: file.patch },
    ]),
  );
}

/** `read-full-diff`, or no tool when every file is shown in full or has no
 * diff to read. */
function diffTools(
  planned: PlannedFile[],
  readable: Map<string, ReadableDiff>,
  maxChars: number | null,
): ToolHandler[] {
  const anyReadable = planned.some(
    (file) =>
      file.state === "partial" ||
      file.state === "summarized" ||
      file.state === "dropped",
  );
  return anyReadable
    ? [
        {
          name: "read-full-diff",
          tool: READ_FULL_DIFF_TOOL,
          run: (args: unknown) => readFullDiff(readable, args, maxChars),
        },
      ]
    : [];
}

/** Puts the rendered text and the tools together with the coverage, the
 * warnings and the seen paths of the round. */
function preparedDiff(
  input: PrepareDiffInput,
  parts: {
    planned: PlannedFile[];
    sections: string;
    lists: string;
    tools: ToolHandler[];
    failed: string[];
  },
): PreparedDiff {
  const { planned, sections, lists, tools, failed } = parts;
  const unchanged = input.unchangedPaths ?? [];
  const coverage = coverageFromPlan(planned, unchanged);
  // A file that fell back to partial and was then dropped is reported as
  // dropped only.
  const stillPartial = failed
    .filter((path) => coverage.partial.includes(path))
    .sort();
  return {
    sections,
    notShown: lists,
    diff: [sections, lists].filter(Boolean).join("\n\n"),
    tools,
    coverage,
    warnings: coverageWarnings(coverage, input.catchesUp, stillPartial),
    seenPaths: pathsSeenInRound(planned),
    planned,
  };
}

export async function prepareReviewDiff(
  input: PrepareDiffInput,
): Promise<PreparedDiff> {
  const limits = input.limits ?? diffLimitsFrom();
  const planned = planDiff(input.files, limits.diff, limits.filePatch);
  const { summaries, failed } = await summarizeFiles(input, planned);
  const { sections, lists } = renderPlanned(
    planned,
    summaries,
    input.tools,
    limits,
  );
  const readable = readableDiffs(planned);
  const tools = diffTools(planned, readable, input.readDiffMaxChars);
  return preparedDiff(input, { planned, sections, lists, tools, failed });
}
