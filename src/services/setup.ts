/** `init`/`remake` orchestration. The dashboard calls `runInitOrRemake`
 * directly. It used to re-spawn the CLI as a subprocess, a second
 * execution path with its own failure modes. */
import { recordContradictions } from "../store/rule_events.ts";
import { aiProviderName, createAiProvider } from "../ai/provider.ts";
import { enrichFacts, synthesizeSections } from "../knowledge/synthesis.ts";
import { collectSource } from "../github/collect.ts";
import { GhClient } from "../github/gh.ts";
import { PatClient } from "../github/pat.ts";
import {
  clientFor as appClientFor,
  resolveInstallationId,
} from "./app_access.ts";
import { extractFacts } from "../knowledge/facts.ts";
import {
  reviewSignalCount,
  synthesizeReviewGuides,
} from "../knowledge/guide.ts";
import type { GuideEditInput, ReviewDocuments } from "../knowledge/guide.ts";
import { guideFindingKeys } from "../knowledge/guide.ts";
import type { RuleEntry } from "../knowledge/rules.ts";
import {
  formatLearnedPrs,
  LEARNED_PRS_FILE,
  learnedPrs,
  parseLearnedPrs,
  type LearnedPrs,
} from "../knowledge/learned_prs.ts";
import {
  assembleSkill,
  codebaseBody,
  extractSections,
  factSectionHashes,
} from "../knowledge/skill.ts";
import { validateSkill } from "../knowledge/validate.ts";
import { codebaseSectionKeys } from "../knowledge/sections.ts";
import {
  readConfig,
  reposDir,
  resolveAppPrivateKey,
  resolveRepoSettings,
  resolvedAiToken,
  writeRepoConfig,
} from "../config.ts";
import {
  aiCostKindOf,
  attachAiCostsToJob,
  insertAiCost,
} from "../store/ai_costs.ts";
import { insertFinishedJob } from "../store/jobs.ts";
import { currentRateLimitJobId } from "./rate_limit.ts";
import { readState, writeState } from "../store/skill_state.ts";
import { cacheSet } from "../store/cache_db.ts";
import { log, timed, withCliLogsToStderr, withLogSink } from "../util/log.ts";
import { printRunSummary, summaryFromMetrics } from "../util/run_summary.ts";
import { enqueue, registerHandler } from "./jobs.ts";
import { resolveConcurrency } from "./concurrency.ts";
import { closeAppDb, isAppDbOpen, openAppDb } from "../store/app_db.ts";
import {
  getRepo,
  markKnowledgeBuilt,
  registerCliRepo,
  setDefaultBranch,
} from "../store/repos.ts";
import { nowIso } from "../util/time.ts";
import type { AiResponse, GitHubClient, Options } from "../types.ts";
import type { Fact, Source, State } from "../knowledge/types.ts";
import type { LogFn } from "./jobs.ts";
import type { JobRow } from "../store/rows.ts";
import {
  isNotFound,
  mkdir,
  readTextFile,
  remove,
  stat,
} from "../util/runtime.ts";
import { applyWatchNotes, withMaintainerNotes } from "./watch_notes.ts";
import { addResponseCost, emptyTally, type CostTally } from "../util/cost.ts";
import { costLabel } from "../util/run_summary.ts";
import { ExtractionFailedError, formatError } from "../errors.ts";
import { buildSetupJson } from "./setup_json.ts";
import {
  buildInstructions,
  instructionsJson,
  readRulesFile,
  stabilizeRuleIds,
  writeInstructionsAndRules,
  type InstructionsOutcome,
  type RulesWriteResult,
} from "./rules_build.ts";

export type AiMetrics = CostTally & {
  calls: number;
  tokensIn: number;
  tokensOut: number;
};

export function emptyAiMetrics(): AiMetrics {
  return { calls: 0, tokensIn: 0, tokensOut: 0, ...emptyTally() };
}

/** One AI response into the run totals. */
export function addAiMetrics(metrics: AiMetrics, response: AiResponse): void {
  metrics.calls++;
  metrics.tokensIn += response.tokensIn;
  metrics.tokensOut += response.tokensOut;
  addResponseCost(metrics, response);
}

export async function recordAiCost(
  repo: string,
  job: string,
  response: AiResponse,
): Promise<void> {
  // Spend that is not on a review row goes to app.db, which Usage reads and
  // clearing knowledge never touches. app.db is open in serve and during a
  // CLI init or sync. A CLI review records its spend on its own review row.
  const kind = aiCostKindOf(job);
  if (kind && isAppDbOpen()) {
    const jobId = currentRateLimitJobId();
    insertAiCost({
      repo,
      jobId,
      kind,
      job,
      provider: response.provider,
      model: response.model,
      tokensIn: response.tokensIn,
      tokensOut: response.tokensOut,
      costUsd: response.cost,
      source: jobId ? "server" : "cli",
    });
  }
  // The cache keeps feeding the time and cost estimates.
  await cacheSet(
    "cost",
    `${repo}:${crypto.randomUUID()}`,
    JSON.stringify({
      at: new Date().toISOString(),
      job,
      provider: response.provider,
      model: response.model,
      tokensIn: response.tokensIn,
      tokensOut: response.tokensOut,
      usd: response.cost ?? null,
      status: response.cost === undefined ? "unknown" : "known",
    }),
  );
}

export function clientFor(options: Options): GitHubClient {
  if (options.auth === "pat") {
    return new PatClient(options.githubPat ?? "", options.debug);
  }
  return new GhClient(options.debug);
}

function optionsForState(
  options: Options,
): Omit<Options, "command" | "aiToken" | "githubPat"> {
  const {
    command: _,
    aiToken: __,
    githubPat: ___,
    excludePrs: ____,
    ...rest
  } = options;
  return rest;
}

function emptyState(options: Options): State {
  const source: Source = {
    repo: {},
    tree: [],
    treeSha: {},
    files: {},
    pullRequests: [],
    commits: [],
  };
  return {
    version: 1,
    repo: options.repo,
    options: optionsForState(options),
    source,
    facts: [],
    sectionHashes: {},
    scanDone: {
      pullRequests: 0,
      commits: 0,
      updatedAt: new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  };
}

async function skillPath(repo: string): Promise<string> {
  const path = `${reposDir()}/${repo}/SKILL.md`;
  await mkdir(`${reposDir()}/${repo}`, { recursive: true });
  return path;
}

async function writeReviewDocuments(
  repo: string,
  documents: ReviewDocuments | undefined,
  signalCount: number,
): Promise<void> {
  const directory = `${reposDir()}/${repo}`;
  if (!documents) {
    // `undefined` means two different things. Below the signal threshold there
    // is nothing to write, so the files are removed and the reason is one line.
    // A run with a failed extraction unit never gets here, so a low count
    // means every unit answered.
    // When the AI produced no usable guide, the existing files are kept: a
    // provider hiccup must not delete a guide the last run wrote.
    if (signalCount <= 2) {
      log(
        "write",
        `PR_REVIEW_GUIDE.md skipped: found ${signalCount} review signals, needs at least 3`,
      );
      await Promise.all([
        remove(`${directory}/PR_REVIEW_GUIDE.md`).catch(() => {}),
        remove(`${directory}/PR_REVIEW_DETAILED_GUIDE.md`).catch(() => {}),
      ]);
    } else {
      log(
        "write",
        "PR_REVIEW_GUIDE.md not regenerated: the AI produced no guide, keeping any existing file",
      );
    }
    return;
  }
  const { writeTextFileAtomic } = await import("../util/atomic.ts");
  await writeTextFileAtomic(`${directory}/PR_REVIEW_GUIDE.md`, documents.guide);
  if (documents.detailed) {
    await writeTextFileAtomic(
      `${directory}/PR_REVIEW_DETAILED_GUIDE.md`,
      documents.detailed,
    );
  } else {
    await remove(`${directory}/PR_REVIEW_DETAILED_GUIDE.md`).catch(() => {});
  }
}

/** Puts the commit watch maintainer notes at the end of the detailed guide,
 * which every review reads. Called after the guides are written, so a guide
 * the AI just rebuilt keeps them. */
async function writeMaintainerNotes(
  repo: string,
  lines: string[],
): Promise<void> {
  const path = `${reposDir()}/${repo}/PR_REVIEW_DETAILED_GUIDE.md`;
  let current = "";
  try {
    current = await readTextFile(path);
  } catch {
    // No detailed guide yet: the notes start one.
  }
  const { writeTextFileAtomic } = await import("../util/atomic.ts");
  await writeTextFileAtomic(path, withMaintainerNotes(current, lines));
}

/** The sections this run rebuilds. With no previous state, or after the high
 * model or the synthesis version changed, that is every section: `undefined`
 * on a first run, all keys after a change. Otherwise the sections whose facts
 * changed, and every codebase section that has facts but is missing from the
 * CODEBASE.md on disk. That last rule rebuilds a section an earlier run lost,
 * for example one 0.6.13 dropped on a sync, instead of keeping it missing
 * until its facts change. */
export function dirtySectionKeys(
  previous: State | undefined,
  options: Pick<Options, "highModel" | "synthesisVersion">,
  hashes: Record<string, string>,
  previousCodebase?: string,
): Set<string> | undefined {
  if (!previous) return undefined;
  const synthesisChanged =
    previous.options.highModel !== options.highModel ||
    previous.options.synthesisVersion !== options.synthesisVersion;
  if (synthesisChanged) return new Set(Object.keys(hashes));
  const onDisk = previousCodebase ? extractSections(previousCodebase) : {};
  return new Set(
    Object.entries(hashes)
      .filter(
        ([key, hash]) =>
          previous.sectionHashes[key] !== hash ||
          (codebaseSectionKeys.has(key) && !onDisk[key]),
      )
      .map(([key]) => key),
  );
}

/** The sections that still have facts and that this run did not rebuild, so
 * their previous text is still right. */
export function unchangedSectionKeys(
  hashes: Record<string, string>,
  dirty: Set<string> | undefined,
): Set<string> {
  if (!dirty) return new Set();
  return new Set(Object.keys(hashes).filter((key) => !dirty.has(key)));
}

/** The CODEBASE.md body. A sync rebuilds only the sections whose facts
 * changed, so a section in `keep` keeps the text the last run wrote, the way
 * `assembleSkill` keeps an unchanged skill section. `keep` holds the
 * unchanged sections and those whose synthesis call failed: a failed call is
 * not an answer. A rebuilt section takes its new text, and one that came back
 * empty is dropped: the old text was written from facts that are gone. */
export function mergeCodebaseSections(
  previousMarkdown: string | undefined,
  overrides: Record<string, string>,
  keep: Set<string>,
): string {
  const previous = previousMarkdown ? extractSections(previousMarkdown) : {};
  const kept = Object.fromEntries(
    Object.entries(previous).filter(([key]) => keep.has(key)),
  );
  return codebaseBody({ ...kept, ...overrides });
}

async function readCodebaseDocument(repo: string): Promise<string | undefined> {
  try {
    return await readTextFile(`${reposDir()}/${repo}/CODEBASE.md`);
  } catch {
    // No CODEBASE.md yet.
    return undefined;
  }
}

/** Writes the codebase-description sections (layout/style/tests/devloop) to
 * their own file, so `review` can check a pull request against how this
 * repository's code actually looks, not just the review-bar checklist. Every
 * section body is authored by the synthesis job. The skill links to this file
 * rather than repeating it. */
async function writeCodebaseDocument(
  repo: string,
  overrides: Record<string, string> = {},
  keep: Set<string> = new Set(),
): Promise<void> {
  const path = `${reposDir()}/${repo}/CODEBASE.md`;
  const previous = await readCodebaseDocument(repo);
  const body = mergeCodebaseSections(previous, overrides, keep);
  if (!body) {
    // Keep any existing file: `SKILL.md` links to it, and removing it would
    // leave that link dangling. A guide the last run wrote is better than a
    // broken link.
    log(
      "write",
      "CODEBASE.md not regenerated: the AI produced no codebase sections, keeping any existing file",
    );
    return;
  }
  const { writeTextFileAtomic } = await import("../util/atomic.ts");
  await writeTextFileAtomic(
    path,
    `# Codebase conventions for ${repo}\n\nHow this repository's code is actually structured and written. A pull request that departs from these observed conventions is worth flagging even without a matching review-bar rule.\n\n${body}\n`,
  );
}

export type ReviewGuideStatus = {
  /** `kept` is a guide the last run wrote that this run could not rebuild. */
  reviewGuide: "detailed" | "single" | "kept" | "skipped";
  detailed: boolean;
};

/** The review guides on disk once this run has written its files. When the AI
 * produced no guide above the signal threshold, `writeReviewDocuments` keeps
 * the last run's files, and every review still reads them. Below the
 * threshold it removes them. */
export async function reviewGuideStatus(
  repo: string,
  documents: ReviewDocuments | undefined,
  signalCount: number,
): Promise<ReviewGuideStatus> {
  if (documents) {
    return documents.detailed
      ? { reviewGuide: "detailed", detailed: true }
      : { reviewGuide: "single", detailed: false };
  }
  const skipped: ReviewGuideStatus = {
    reviewGuide: "skipped",
    detailed: false,
  };
  if (signalCount <= 2) return skipped;
  const directory = `${reposDir()}/${repo}`;
  const exists = (name: string) =>
    stat(`${directory}/${name}`).then(
      () => true,
      () => false,
    );
  if (!(await exists("PR_REVIEW_GUIDE.md"))) return skipped;
  return {
    reviewGuide: "kept",
    detailed: await exists("PR_REVIEW_DETAILED_GUIDE.md"),
  };
}

export function addReviewLink(
  markdown: string,
  guide: ReviewGuideStatus,
): string {
  if (guide.reviewGuide === "skipped") return markdown;
  const detailedLink = guide.detailed
    ? " See [PR_REVIEW_DETAILED_GUIDE.md](PR_REVIEW_DETAILED_GUIDE.md) for evidence."
    : "";
  return `${markdown.trimEnd()}\n\n## Pull request review guides\n\n- Read [PR_REVIEW_GUIDE.md](PR_REVIEW_GUIDE.md).${detailedLink}\n`;
}

/** Thrown at a checkpoint after Stop on the dashboard. Nothing is written
 * once it is thrown. */
export class StoppedError extends Error {}

/** A Stop is honoured between phases: an AI call that already started
 * finishes, then no new phase starts and nothing is written. */
function stopIfAsked(signal: AbortSignal | undefined, phase: string): void {
  if (signal?.aborted) {
    throw new StoppedError(`stopped before ${phase}, nothing was written`);
  }
}

export async function runInitOrRemake(
  options: Options,
  signal?: AbortSignal,
  client?: GitHubClient,
): Promise<void> {
  const openedAppDb = !isAppDbOpen();
  if (openedAppDb) await openAppDb();
  // A run outside a `serve` job is a CLI run. It gets its own finished job
  // row, so the Activity list and Usage show it with its cost.
  const fromCli = openedAppDb && currentRateLimitJobId() === undefined;
  const startedAt = new Date().toISOString();
  let failure: unknown;
  try {
    // With `--json` stdout carries the one document, so progress moves to
    // stderr.
    if (options.json) {
      await withCliLogsToStderr(() => initOrRemake(options, signal, client));
    } else await initOrRemake(options, signal, client);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (fromCli) {
      try {
        const jobId = crypto.randomUUID();
        insertFinishedJob({
          id: jobId,
          type: options.command === "remake" ? "remake" : "init",
          repo: options.repo,
          args: { source: "cli" },
          status: failure === undefined ? "done" : "failed",
          startedAt,
          error:
            failure === undefined
              ? undefined
              : failure instanceof Error
                ? failure.message
                : String(failure),
        });
        attachAiCostsToJob(options.repo, startedAt, jobId);
      } catch (error) {
        log(
          "setup",
          `could not record this run for the dashboard: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (openedAppDb) await closeAppDb();
  }
}

/** What the next sync needs to edit the guide: the findings this guide was
 * written from, and how many edits since its last full rewrite. A sync that
 * kept the guide as it was does not count, and a full rewrite starts again. */
export function guideState(
  previous: State | null | undefined,
  outcome: { mode?: "full" | "edit" | "unchanged" },
  documents: ReviewDocuments | undefined,
  facts: Fact[],
): Pick<State, "guide"> {
  if (!documents) return previous?.guide ? { guide: previous.guide } : {};
  const edits = previous?.guide?.edits ?? 0;
  return {
    guide: {
      findings: guideFindingKeys(facts),
      edits:
        outcome.mode === "edit"
          ? edits + 1
          : outcome.mode === "unchanged"
            ? edits
            : 0,
    },
  };
}

/** How many syncs whose guide input changed edit the guide before one
 * rewrites it in full. */
export const DEFAULT_GUIDE_FULL_EVERY = 10;

/** The guide on disk to edit, or `undefined` when this build rewrites it in
 * full: `init`, `sync --full-guide`, `--guide-full-every=1`, the N-th
 * changed sync, or no earlier guide, rules or finding list to edit from. */
export async function guideEditInput(
  options: Options,
  previous: State | null | undefined,
  rules: Record<string, RuleEntry> | undefined,
): Promise<GuideEditInput | undefined> {
  if (options.command === "init" || options.fullGuide) return undefined;
  const every =
    readConfig().repos?.[options.repo]?.guideFullEvery ??
    DEFAULT_GUIDE_FULL_EVERY;
  if (every === 1) return undefined;
  const edits = previous?.guide?.edits ?? 0;
  // The count only decides once the findings changed: a sync whose findings
  // are the same keeps the guide, whatever the count.
  const rewriteIfChanged = every > 0 && edits + 1 >= every;
  if (rewriteIfChanged) {
    log(
      "ai",
      `${edits} edits since the last full rewrite, --guide-full-every=${every}: a changed guide is rewritten in full`,
    );
  }
  const findings = previous?.guide?.findings;
  if (!findings || !rules) return undefined;
  const directory = `${reposDir()}/${options.repo}`;
  // Only a missing file means "no such guide". Any other read error rewrites
  // in full, so the two guides are never edited apart.
  const UNREADABLE = Symbol("unreadable");
  const read = (name: string) =>
    readTextFile(`${directory}/${name}`).catch((error: unknown) =>
      isNotFound(error) ? undefined : UNREADABLE,
    );
  const [guide, detailed] = await Promise.all([
    read("PR_REVIEW_GUIDE.md"),
    read("PR_REVIEW_DETAILED_GUIDE.md"),
  ]);
  if (!guide || guide === UNREADABLE || detailed === UNREADABLE) {
    return undefined;
  }
  // The last build wrote a detailed guide that is gone now: rewrite in full.
  const hadDetailed = Object.values(rules).some(
    (rule) => rule.file === "PR_REVIEW_DETAILED_GUIDE.md",
  );
  if (hadDetailed && detailed === undefined) return undefined;
  // An empty guide file is not a guide to edit.
  if (!guide.trim() || (detailed !== undefined && !detailed.trim())) {
    return undefined;
  }
  return {
    guide,
    ...(detailed !== undefined ? { detailed } : {}),
    rules,
    findings,
    ...(rewriteIfChanged ? { rewriteIfChanged: true } : {}),
  };
}

/** Whether an earlier build's guides, rules or skill are on disk, and the
 * list of pull requests it learned from, when it left a readable one. */
async function priorLearnedPrs(
  repo: string,
): Promise<{ priorBuild: boolean; list: LearnedPrs | undefined }> {
  const directory = `${reposDir()}/${repo}`;
  const present = await Promise.all(
    [
      "PR_REVIEW_GUIDE.md",
      "PR_REVIEW_DETAILED_GUIDE.md",
      "RULES.json",
      "SKILL.md",
    ].map((name) =>
      stat(`${directory}/${name}`).then(
        () => true,
        () => false,
      ),
    ),
  );
  let list: LearnedPrs | undefined;
  try {
    list = parseLearnedPrs(
      await readTextFile(`${directory}/${LEARNED_PRS_FILE}`),
    );
  } catch {
    list = undefined;
  }
  return { priorBuild: present.some(Boolean), list };
}

type AiProvider = NonNullable<ReturnType<typeof createAiProvider>>;
type AiUsage = (job: string, response: AiResponse) => Promise<void>;
type CollectedSource = Awaited<ReturnType<typeof collectSource>>;
type SkillValidation = Awaited<ReturnType<typeof validateSkill>>;

/** Turning review references on re-reads every pull request once, so the
 * guide rules get links to the review comments they came from. */
function decideReferenceBackfill(options: Options): {
  options: Options;
  backfillLinks: boolean;
} {
  const repoConfig = readConfig().repos?.[options.repo];
  const backfillLinks =
    repoConfig?.reviewReferences === true && !repoConfig.referencesBackfilledAt;
  if (!backfillLinks) return { options, backfillLinks };
  log(
    "fetch",
    "review references are on: reading every pull request again once for comment links",
  );
  return {
    options: { ...options, refreshCommentLinks: true },
    backfillLinks,
  };
}

/** The state of the last build. A sync needs one, and takes from it the
 * limits this run was not given, written into `options`. */
async function readPreviousState(options: Options): Promise<State | undefined> {
  const previous = await readState(options.repo);
  if (options.command === "remake" && !previous) {
    throw new Error(
      "sync requires a previous init or sync for this repository",
    );
  }
  if (options.command === "remake" && previous) {
    options.maxCommits ??= previous.options.maxCommits;
    options.maxPrMonths ??= previous.options.maxPrMonths;
    options.maxPullRequestChangeLines ??=
      previous.options.maxPullRequestChangeLines;
  }
  return previous ?? undefined;
}

/** Every guide is AI-authored: with no provider there is nothing to build. */
function createAiProviders(options: Options): {
  lowAi: AiProvider;
  highAi: AiProvider;
} {
  const lowAi = createAiProvider(options, options.lowModel ?? "");
  const highAi = createAiProvider(options, options.highModel ?? "");
  if (!lowAi || !highAi) {
    throw new Error(
      "init requires an AI provider. Run: co-maintainer set --ai=openrouter --token=... --low-model=... --high-model=...",
    );
  }
  log(
    "ai",
    `${aiProviderName(options)} providers configured · low=${options.lowModel} · high=${options.highModel}`,
  );
  return { lowAi, highAi };
}

/** The repository data of this run, and the skill the last one wrote. */
async function fetchRepositoryData(
  client: GitHubClient,
  options: Options,
  previous: State | undefined,
  via: string,
): Promise<{
  source: CollectedSource;
  path: string;
  previousMarkdown: string | undefined;
}> {
  const checkpoint = previous ?? emptyState(options);
  log("fetch", `${options.repo} via ${via}`);
  const source = await timed("fetch repository data", options.logTime, () =>
    collectSource(client, options, previous, async (codebase) => {
      // `instructionFiles` is set even when missing: it is checked against
      // the blob SHAs saved here, so the old contents must not survive them.
      checkpoint.source = {
        ...checkpoint.source,
        tree: codebase.tree,
        treeSha: codebase.treeSha,
        files: codebase.files,
        instructionFiles: codebase.instructionFiles,
      };
      await writeState(checkpoint);
    }),
  );
  log(
    "fetch",
    `source ready · ${
      Object.keys(source.files).length
    } files · ${source.pullRequests.length} PRs · ${source.commits.length} commits`,
  );
  const path = await skillPath(options.repo);
  let previousMarkdown: string | undefined;
  try {
    previousMarkdown = await readTextFile(path);
  } catch {
    // init can create the first output.
  }
  return { source, path, previousMarkdown };
}

function extractDeterministicFacts(
  source: CollectedSource,
  options: Options,
): Fact[] {
  const started = performance.now();
  const facts = extractFacts(source, options);
  if (options.logTime) {
    log(
      "time",
      `extract deterministic facts · ${((performance.now() - started) / 1000).toFixed(2)}s`,
    );
  }
  return facts;
}

/** What the AI steps work from. */
type GuideInput = {
  options: Options;
  previous: State | undefined;
  previousMarkdown: string | undefined;
  source: CollectedSource;
  facts: Fact[];
  lowAi: AiProvider;
  highAi: AiProvider;
  usage: AiUsage;
  signal: AbortSignal | undefined;
};

async function enrichExtractedFacts(
  input: GuideInput,
): Promise<{ facts: Fact[]; droppedClaims: number }> {
  const { options, source, lowAi, usage, signal } = input;
  stopIfAsked(signal, "the AI extraction");
  log("ai", "starting extract_unit jobs");
  const extracted = await timed("extract_unit AI", options.logTime, () =>
    enrichFacts(lowAi, options.repo, input.facts, source, options, usage),
  );
  // Before anything is synthesized or written: the guides of the last
  // build stay, and the failed units, never cached, are sent again.
  if (extracted.failed > 0) {
    throw new ExtractionFailedError(extracted.failed, extracted.units);
  }
  log("ai", `extract_unit complete · ${extracted.facts.length} facts`);
  return {
    facts: extracted.facts,
    droppedClaims: extracted.droppedClaims,
  };
}

/** The rebuilt sections, and the ones whose previous text is kept. */
async function synthesizeDirtySections(
  input: GuideInput,
  facts: Fact[],
): Promise<{
  overrides: Record<string, string>;
  unchangedSections: Set<string>;
}> {
  const { options, previous, previousMarkdown, highAi, usage, signal } = input;
  const hashes = await factSectionHashes(facts);
  const dirtySections = dirtySectionKeys(
    previous,
    options,
    hashes,
    await readCodebaseDocument(options.repo),
  );
  const unchangedSections = unchangedSectionKeys(hashes, dirtySections);
  stopIfAsked(signal, "the section synthesis");
  log(
    "ai",
    `starting synth_section jobs${
      dirtySections ? ` · ${dirtySections.size} dirty sections` : ""
    }`,
  );
  const synth = await timed("synth_section AI", options.logTime, () =>
    synthesizeSections(
      highAi,
      options.repo,
      facts,
      previousMarkdown,
      options.ai,
      options.highModel ?? "",
      options.aiConcurrent,
      usage,
      dirtySections,
    ),
  );
  // A section whose call failed keeps its CODEBASE.md text, as SKILL.md
  // keeps a dropped unit's text.
  for (const key of synth.failed) unchangedSections.add(key);
  log(
    "ai",
    `synth_section complete · ${Object.keys(synth.overrides).length} sections`,
  );
  return { overrides: synth.overrides, unchangedSections };
}

async function synthesizeGuideDocuments(
  input: GuideInput,
  facts: Fact[],
): Promise<{
  reviewDocuments: ReviewDocuments | undefined;
  guideOutcome: { mode?: "full" | "edit" | "unchanged" };
}> {
  const { options, previous, highAi, usage, signal } = input;
  const guideOutcome: { mode?: "full" | "edit" | "unchanged" } = {};
  stopIfAsked(signal, "the review guide");
  log("ai", "starting synth_guide jobs");
  // The last build's rules let the guide AI say which old rule a new line
  // goes against. Read outside the lock: it only shapes the prompt, the ids
  // are mapped under the lock in `writeKnowledgeFiles`.
  const previousRules = (await readRulesFile(options.repo))?.rules;
  const edit = await guideEditInput(options, previous, previousRules);
  const reviewDocuments = await timed("synth_guide AI", options.logTime, () =>
    synthesizeReviewGuides(
      highAi,
      options.repo,
      options.ai,
      options.highModel ?? "",
      options.aiConcurrent,
      facts,
      usage,
      previousRules,
      edit,
      guideOutcome,
    ),
  );
  log(
    "ai",
    reviewDocuments
      ? `synth_guide complete · ${
          reviewDocuments.detailed ? "short + detailed" : "single guide"
        }`
      : reviewSignalCount(facts) > 2
        ? "synth_guide produced no guide"
        : "synth_guide skipped · fewer than 3 review signals",
  );
  return { reviewDocuments, guideOutcome };
}

/** Every AI answer the guides are built from. Nothing is written here. */
async function assembleGuideWithAi(input: GuideInput) {
  const { options, source, highAi, usage, signal } = input;
  try {
    const { facts, droppedClaims } = await enrichExtractedFacts(input);
    const sections = await synthesizeDirtySections(input, facts);
    const guides = await synthesizeGuideDocuments(input, facts);
    stopIfAsked(signal, "the instructions");
    const instructions = await buildInstructions(
      highAi,
      options,
      source,
      usage,
    );
    return { facts, droppedClaims, ...sections, ...guides, instructions };
  } catch (error) {
    if (error instanceof StoppedError) throw error;
    if (error instanceof ExtractionFailedError) throw error;
    // Nothing is written on an AI failure. Fetching and extraction are cached,
    // so a rerun picks up where this stopped instead of starting over.
    throw new Error(
      `AI failed to generate the guides: ${formatError(error)}. ` +
        "Fetching and extraction are cached, so rerunning `co-maintainer sync <owner/repo>` continues without re-fetching.",
    );
  }
}

type AssembledGuide = Awaited<ReturnType<typeof assembleGuideWithAi>>;

/** Logs what is wrong with the skill and returns the final verdict. */
async function validateAssembledSkill(
  options: Options,
  markdown: string,
  source: CollectedSource,
): Promise<SkillValidation> {
  const validation = await timed("validate skill", options.logTime, () =>
    validateSkill(markdown, source),
  );
  // There is no deterministic fallback to reassemble from: a skill the AI could
  // not write correctly is reported rather than rebuilt from facts.
  if (!validation.valid) {
    log("validate", `skill problems kept: ${validation.errors.join(", ")}`);
  }
  const finalValidation = await timed(
    "final skill validation",
    options.logTime,
    () => validateSkill(markdown, source, "warning"),
  );
  if (finalValidation.warnings.length) {
    log(
      "validate",
      `stale references kept: ${finalValidation.warnings.join(", ")}`,
    );
  }
  if (!finalValidation.valid) {
    log(
      "validate",
      `skill problems kept: ${finalValidation.errors.join(", ")}`,
    );
  }
  return finalValidation;
}

/** What one build puts on disk. */
type BuildOutput = {
  options: Options;
  previous: State | undefined;
  source: CollectedSource;
  path: string;
  markdown: string;
  hashes: Record<string, string>;
  guide: AssembledGuide;
  noteLines: string[];
  backfillLinks: boolean;
};

/** The guides, rules and their rows, under the knowledge lock. Returns the
 * documents and instructions as written, with their stable rule ids. */
async function writeKnowledgeFiles(
  output: BuildOutput,
  priorLearned: Awaited<ReturnType<typeof priorLearnedPrs>>,
): Promise<{
  reviewDocuments: ReviewDocuments | undefined;
  instructions: InstructionsOutcome;
  rulesResult: RulesWriteResult;
}> {
  const { options, source, path, guide, noteLines } = output;
  const { facts, overrides, unchangedSections } = guide;
  const { withKnowledgeLock } = await import("../review/guides.ts");
  const { writeTextFileAtomic } = await import("../util/atomic.ts");
  return await withKnowledgeLock(options.repo, async () => {
    // Ids are mapped onto the last build's before the guides are written,
    // so a review that cited R4 still points at the same rule.
    const stable = await stabilizeRuleIds(
      options.repo,
      guide.reviewDocuments,
      guide.instructions,
    );
    const reviewDocuments = stable.documents;
    const instructions = stable.instructions;
    await writeTextFileAtomic(path, output.markdown);
    await writeCodebaseDocument(options.repo, overrides, unchangedSections);
    await writeReviewDocuments(
      options.repo,
      reviewDocuments,
      reviewSignalCount(facts),
    );
    if (noteLines.length > 0) {
      await writeMaintainerNotes(options.repo, noteLines);
    }
    const rulesResult = await writeInstructionsAndRules({
      repo: options.repo,
      command: options.command,
      documents: reviewDocuments,
      signalCount: reviewSignalCount(facts),
      instructions,
      source,
      lastIds: stable.lastIds,
    });
    const head = source.commits[0] as { sha?: string } | undefined;
    const baseSha = head?.sha ? String(head.sha) : new Date().toISOString();
    // A CLI init has no app.db row for the repository yet. Without one the
    // dashboard never sees what it built. A dashboard job already has one.
    registerCliRepo(options.repo);
    markKnowledgeBuilt(options.repo, baseSha);
    setDefaultBranch(options.repo, String(source.repo.default_branch ?? ""));
    // The dashboard repo page lists guide rules a newer rule went against.
    recordContradictions(options.repo, rulesResult.contradicted);
    await writeTextFileAtomic(
      `${reposDir()}/${options.repo}/${LEARNED_PRS_FILE}`,
      formatLearnedPrs(
        learnedPrs(
          source.pullRequests.map((pr) => pr.number),
          priorLearned.priorBuild,
          priorLearned.list,
        ),
      ),
    );
    return { reviewDocuments, instructions, rulesResult };
  });
}

/** Remember everything but the token, so `sync owner/repo` alone
 * (no flags, no prompts) reuses what this run resolved.
 * AI, models and auth are not copied as the repository's own values: a
 * copy outranked every later account change. They are kept as the init
 * fallback instead, used only where the account has no value. */
async function saveRepoOptions(
  options: Options,
  backfillLinks: boolean,
): Promise<void> {
  await writeRepoConfig(options.repo, {
    initFallback: {
      ai: options.ai,
      lowModel: options.lowModel,
      highModel: options.highModel,
      auth: options.auth,
    },
    maxCommits: options.maxCommits,
    maxPrMonths: options.maxPrMonths,
    maxPullRequestChangeLines: options.maxPullRequestChangeLines,
    maxComments: options.maxComments,
    includeCodebase: options.includeCodebase,
    includePullRequests: options.includePullRequests,
    includePullRequestChanges: options.includePullRequestChanges,
    includeCommitHistory: options.includeCommitHistory,
    includeHowRepoWorks: options.includeHowRepoWorks,
    onlyRequestChangedPr: options.onlyRequestChangedPr,
    prState: options.prState,
    agentInstructions: options.agentInstructions,
    agentInstructionsMaxChars: options.agentInstructionsMaxChars,
    ...(backfillLinks
      ? { referencesBackfilledAt: new Date().toISOString() }
      : {}),
  });
}

async function writeGuideAndState(
  output: BuildOutput,
  priorLearned: Awaited<ReturnType<typeof priorLearnedPrs>>,
) {
  const { options, previous, source, guide } = output;
  const written = await writeKnowledgeFiles(output, priorLearned);
  await writeState({
    version: 1,
    repo: options.repo,
    options: optionsForState(options),
    source,
    facts: guide.facts,
    sectionHashes: output.hashes,
    ...guideState(
      previous,
      guide.guideOutcome,
      written.reviewDocuments,
      guide.facts,
    ),
    scanDone: {
      pullRequests: source.pullRequests.length,
      commits: source.commits.length,
      updatedAt: new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  });
  await saveRepoOptions(options, output.backfillLinks);
  return written;
}

/** The closing log lines, the run summary and, with `--json`, the document. */
function reportBuild(report: {
  options: Options;
  source: CollectedSource;
  path: string;
  changed: string[];
  facts: number;
  droppedClaims: number;
  reviewGuide: ReviewGuideStatus["reviewGuide"];
  validation: SkillValidation;
  instructions: InstructionsOutcome;
  rulesResult: RulesWriteResult;
  aiMetrics: AiMetrics;
  started: number;
}): void {
  const { options, source, path, changed, facts, droppedClaims } = report;
  const { validation, rulesResult, aiMetrics, started } = report;
  log(
    "write",
    `${path} · ${
      changed.length ? `updated ${changed.join(", ")}` : "already current"
    }`,
  );
  log(
    "done",
    `${facts} facts kept · ${droppedClaims} claims dropped for naming an identifier or path the repository lacks`,
  );
  log(
    "done",
    `${facts} facts · ${source.pullRequests.length} pull requests · ${source.commits.length} commits`,
  );
  if (source.treePartial) {
    log(
      "done",
      "partial result: GitHub truncated the file list, so some files of the repository were not seen",
    );
  }
  const summary = summaryFromMetrics(aiMetrics, performance.now() - started);
  printRunSummary(summary);
  if (options.json) {
    console.log(
      buildSetupJson({
        command: options.command === "remake" ? "sync" : "init",
        repo: options.repo,
        skillPath: path,
        changed,
        facts,
        droppedClaims,
        pullRequests: source.pullRequests.length,
        commits: source.commits.length,
        partial: source.treePartial,
        reviewGuide: report.reviewGuide,
        validation: {
          errors: validation.errors,
          warnings: validation.warnings,
        },
        // Only when the instructions did something, so `sync --json` for a
        // repository without instruction files prints what it printed before.
        ...(rulesResult.reported
          ? {
              instructions: instructionsJson(report.instructions),
              ruleChanges: rulesResult.changes,
              contradicted: rulesResult.contradicted,
            }
          : {}),
        summary,
      }),
    );
  }
  if (options.logTime) {
    log(
      "time",
      `AI total · calls=${aiMetrics.calls} · input=${aiMetrics.tokensIn} tokens · output=${aiMetrics.tokensOut} tokens · cost=${costLabel(
        aiMetrics,
      )}`,
    );
    log(
      "time",
      `total init/sync · ${((performance.now() - started) / 1000).toFixed(2)}s`,
    );
  }
}

async function initOrRemake(
  requested: Options,
  signal?: AbortSignal,
  appClient?: GitHubClient,
): Promise<void> {
  const { options, backfillLinks } = decideReferenceBackfill(requested);
  const started = performance.now();
  const aiMetrics = emptyAiMetrics();
  const previous = await readPreviousState(options);
  // Read before anything is written: what the earlier build learned from
  // still reaches this one through its rules and kept guide.
  const priorLearned = await priorLearnedPrs(options.repo);
  const client = appClient ?? clientFor(options);
  const { lowAi, highAi } = createAiProviders(options);
  const { source, path, previousMarkdown } = await fetchRepositoryData(
    client,
    options,
    previous,
    appClient ? "app" : options.auth,
  );
  const usage: AiUsage = async (job, response) => {
    addAiMetrics(aiMetrics, response);
    await recordAiCost(options.repo, job, response);
  };
  const guide = await assembleGuideWithAi({
    options,
    previous,
    previousMarkdown,
    source,
    facts: extractDeterministicFacts(source, options),
    lowAi,
    highAi,
    usage,
    signal,
  });
  const skill = await timed("assemble skill", options.logTime, () =>
    assembleSkill(
      options.repo,
      guide.facts,
      previousMarkdown,
      previous?.sectionHashes ?? {},
      guide.overrides,
    ),
  );
  const { reviewGuide, detailed } = await reviewGuideStatus(
    options.repo,
    guide.reviewDocuments,
    reviewSignalCount(guide.facts),
  );
  const markdown = addReviewLink(skill.markdown, { reviewGuide, detailed });
  // What maintainers said on commit watch issues since the last sync.
  const noteLines = await applyWatchNotes(options.repo, lowAi, (response) =>
    usage("watch_note", response),
  );
  const validation = await validateAssembledSkill(options, markdown, source);
  stopIfAsked(signal, "writing the files");
  const output = { options, previous, source, path, markdown, guide };
  const written = await timed("write skill and state", options.logTime, () =>
    writeGuideAndState(
      { ...output, hashes: skill.hashes, noteLines, backfillLinks },
      priorLearned,
    ),
  );
  reportBuild({
    options,
    source,
    path,
    changed: skill.changed,
    facts: guide.facts.length,
    droppedClaims: guide.droppedClaims,
    reviewGuide,
    validation,
    instructions: written.instructions,
    rulesResult: written.rulesResult,
    aiMetrics,
    started,
  });
}

/** Builds `Options` for a server-triggered `init`/`remake` from config
 * alone, no CLI flags, no interactive prompt, there is no terminal here. */
export function optionsFromConfig(
  repo: string,
  command: "init" | "remake",
  viaApp = false,
): Options {
  const config = readConfig();
  const repoConfig = config.repos?.[repo] ?? {};
  const settings = resolveRepoSettings(config, repo);
  const auth = settings.auth.value as Options["auth"];
  if (auth === "pat" && !config.githubPat && !viaApp) {
    throw new Error(
      "auth=pat requires a GitHub PAT. Run: co-maintainer set --github-pat=...",
    );
  }
  const ai = settings.ai.value as Options["ai"];
  const lowModel = settings.lowModel.value;
  const highModel = settings.highModel.value;
  const aiToken = resolvedAiToken(config, ai);
  // Every guide is AI-authored: init and sync cannot run without a provider.
  if (ai === "none") {
    throw new Error(
      "init and sync need an AI provider. Run: co-maintainer set --ai=openrouter --token=... --low-model=... --high-model=...",
    );
  }
  if ((!aiToken && ai !== "openai-compatible") || !lowModel || !highModel) {
    throw new Error(
      "AI is enabled but token/low-model/high-model are not fully configured. Run: " +
        "co-maintainer set --token=... --low-model=... --high-model=...",
    );
  }
  const concurrency = resolveConcurrency(repo, config);
  return {
    command,
    repo,
    debug: false,
    logTime: true,
    improveMatrix: 1,
    ghConcurrent: concurrency.gh,
    aiConcurrent: concurrency.ai,
    auth,
    githubPat: config.githubPat,
    ai,
    aiToken,
    lowModel,
    highModel,
    synthesisVersion: 17,
    includeCodebase: repoConfig.includeCodebase ?? true,
    includePullRequests: repoConfig.includePullRequests ?? true,
    includePullRequestChanges: repoConfig.includePullRequestChanges ?? true,
    includeCommitHistory: repoConfig.includeCommitHistory ?? true,
    includeHowRepoWorks: repoConfig.includeHowRepoWorks ?? true,
    onlyRequestChangedPr: repoConfig.onlyRequestChangedPr === true,
    prState: repoConfig.prState,
    maxCommits: repoConfig.maxCommits ?? config.defaults?.maxCommits,
    maxPrMonths: repoConfig.maxPrMonths ?? config.defaults?.maxPrMonths,
    maxPullRequestChangeLines:
      repoConfig.maxPullRequestChangeLines ??
      config.defaults?.maxPullRequestChangeLines,
    maxComments: repoConfig.maxComments,
    agentInstructions: repoConfig.agentInstructions,
    agentInstructionsMaxChars: repoConfig.agentInstructionsMaxChars,
  };
}

async function appClientForRepo(
  repo: string,
): Promise<GitHubClient | undefined> {
  const config = readConfig();
  if (!config.githubAppId || !resolveAppPrivateKey(config)) return undefined;
  let installationId: number | undefined;
  try {
    installationId = await resolveInstallationId(repo);
  } catch {
    // The App could not be asked. Fall back to the saved gh or PAT login.
    return undefined;
  }
  return installationId === undefined
    ? undefined
    : appClientFor(installationId);
}

/** `runner` defaults to the real `runInitOrRemake`. Tests substitute a fake
 * to check the option merging and log wiring without touching the network. */
// The signal the queue passes to `run` reaches the phase checkpoints in
// `initOrRemake`: a Stop lets the running fetch or AI call finish, then no new
// phase starts and nothing is written.
export function buildSetupHandler(
  runner: typeof runInitOrRemake = runInitOrRemake,
): {
  run(job: JobRow, jobLog: LogFn, signal?: AbortSignal): Promise<void>;
} {
  return {
    async run(job: JobRow, jobLog: LogFn, signal?: AbortSignal): Promise<void> {
      const overrides = JSON.parse(job.args || "{}") as Partial<Options>;
      // A server with the App reads the repository as the App, so init, sync
      // and remake need no `gh` login and no PAT. The id comes from the
      // repository's own row, never from the job's arguments, and the token
      // stays inside the client.
      const appClient = await appClientForRepo(job.repo);
      const options: Options = {
        ...optionsFromConfig(
          job.repo,
          job.type as "init" | "remake",
          appClient !== undefined,
        ),
        ...overrides,
        command: job.type as Options["command"],
        repo: job.repo,
      };
      if (options.command === "remake" && !(await readState(options.repo))) {
        jobLog(
          "info",
          "No previous init in the cache. Building knowledge from scratch.",
        );
        options.command = "init";
      }
      await withLogSink(
        (phase, message) => jobLog("info", `[${phase}] ${message}`),
        () => runner(options, signal, appClient),
      );
      if (!getRepo(job.repo)?.knowledge_built_at) {
        markKnowledgeBuilt(job.repo, await builtBaseSha(job.repo));
      }
      const state = await readState(job.repo);
      setDefaultBranch(
        job.repo,
        String(state?.source.repo.default_branch ?? ""),
      );
    },
  };
}

/** The head commit of the default branch as of the fetch that just ran.
 * Falls back to the build timestamp when commit history was not collected,
 * which is what this column held before. */
async function builtBaseSha(repo: string): Promise<string> {
  const state = await readState(repo);
  const head = state?.source.commits[0] as { sha?: string } | undefined;
  return head?.sha ? String(head.sha) : nowIso();
}

/** No `reconcile` hook: `run` is idempotent, so an orphan from a crash is
 * simply requeued and run again from the top. */
export function registerSetupJobHandler(): void {
  const handler = buildSetupHandler();
  registerHandler("init", handler);
  registerHandler("remake", handler);
}

export function enqueueSetup(
  repo: string,
  command: "init" | "remake",
  overrides: Partial<Options> = {},
  /** Pull requests opened in the last 30 days. Queued inits start in this
   * order, highest first. */
  recentPulls?: number,
): { id: string; debounced: boolean } {
  const concurrency = resolveConcurrency(repo);
  return enqueue({
    type: command,
    repo,
    args: {
      ghConcurrent: concurrency.gh,
      aiConcurrent: concurrency.ai,
      ...overrides,
      recentPulls,
    },
    queueKey: `setup:${repo}`,
  });
}
