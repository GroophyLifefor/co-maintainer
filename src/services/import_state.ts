/** `import-state`: the `co-maintainer-state` branch that serverless CI wrote,
 * copied into the server store of one repository. The guides and rules go to
 * the repos directory, and the findings of each pull request into app.db as
 * one earlier round, so the first server review carries them on. The branch is
 * read through the GitHub API, the server has no checkout of it. */
import { utimes } from "node:fs/promises";
import { reposDir } from "../config.ts";
import { CliError, EXIT_RUNTIME } from "../errors.ts";
import { GitHubHttpError } from "../github/client.ts";
import { parseRules, RULES_FILE } from "../knowledge/rules.ts";
import {
  MAX_PULL_STATE_BYTES,
  parsePullState,
  type PullState,
  STATE_BRANCH,
  STATE_FILES,
} from "../local/serverless.ts";
import { getAppDb } from "../store/app_db.ts";
import { insertFinding } from "../store/findings.ts";
import { getRepo, registerCliRepo } from "../store/repos.ts";
import {
  insertReview,
  latestPostedReview,
  setReviewStatus,
} from "../store/reviews.ts";
import {
  getOrCreatePrSubject,
  saveSubjectRevision,
} from "../store/subjects.ts";
import type { GitHubClient, Json } from "../types.ts";
import { writeTextFileAtomic } from "../util/atomic.ts";
import { redact } from "../util/redact.ts";
import { mkdir } from "../util/runtime.ts";
import { withKnowledgeLock } from "../review/guides.ts";

/** The `trigger` of a review row that was imported. */
export const IMPORT_TRIGGER = "import-state";

export type ImportResult = {
  /** Guide files written. Empty when the branch has none, or when the
   * server's guides are newer. */
  guides: string[];
  keptNewerGuides: boolean;
  /** Pull request numbers. */
  imported: number[];
  /** Already reviewed on the server. */
  skipped: number[];
  /** A file that is not a whole state. */
  unreadable: string[];
};

/** Far above what a guide takes, so only a file that grew by mistake is
 * refused before it is read. */
const MAX_GUIDE_BYTES = 4 * 1024 * 1024;

/** The pull states are all held before the first one is written, so they are
 * bounded together too. */
const MAX_PULL_FILES = 5000;
const MAX_PULLS_BYTES = 64 * 1024 * 1024;

const PULL_FILE = /^reviews\/pr-([1-9]\d*)\.json$/;

type Blob = { path: string; sha: string; size: number };

function unreadableBranch(detail: string): CliError {
  return new CliError(
    "state_branch_unreadable",
    `Could not read the ${STATE_BRANCH} branch: ${detail}`,
    undefined,
    EXIT_RUNTIME,
  );
}

async function branchFiles(
  client: GitHubClient,
  repo: string,
): Promise<Blob[]> {
  // A repository that cannot be read answers 404 too, and must not read as
  // "no branch".
  await client.request<Json>(`repos/${repo}`);
  let tree: Json;
  try {
    await client.request<Json>(`repos/${repo}/git/ref/heads/${STATE_BRANCH}`);
    tree = await client.request<Json>(
      `repos/${repo}/git/trees/${STATE_BRANCH}?recursive=1`,
    );
  } catch (error) {
    // A 404 is `repo_not_found` from the gh client. The repository was read
    // above, so here it is the branch that is missing.
    if (
      (error instanceof GitHubHttpError && error.status === 404) ||
      (error instanceof CliError && error.code === "repo_not_found")
    ) {
      throw new CliError(
        "no_state_branch",
        `No ${STATE_BRANCH} branch in ${repo}.`,
        undefined,
        EXIT_RUNTIME,
      );
    }
    throw error;
  }
  if (tree.truncated) throw unreadableBranch("GitHub cut its file list.");
  return ((tree.tree as Json[] | undefined) ?? [])
    .filter((entry) => entry.type === "blob")
    .map((entry) => ({
      path: String(entry.path),
      sha: String(entry.sha),
      size: Number(entry.size),
    }));
}

async function blobText(
  client: GitHubClient,
  repo: string,
  blob: Blob,
): Promise<string> {
  const answer = await client.request<Json>(
    `repos/${repo}/git/blobs/${blob.sha}`,
  );
  if (answer.encoding !== "base64") {
    throw unreadableBranch(`${blob.path} came without its content.`);
  }
  return Buffer.from(String(answer.content), "base64").toString("utf8");
}

/** When `init` built the branch's guides, as `RULES.json` says it. */
function builtAtOf(files: Map<string, string>): string | undefined {
  const text = files.get(RULES_FILE);
  const at = new Date((text && parseRules(text)?.builtAt) || "");
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

async function writeGuides(
  repo: string,
  files: Map<string, string>,
  builtAt: string,
): Promise<void> {
  const directory = `${reposDir()}/${repo}`;
  await withKnowledgeLock(repo, async () => {
    await mkdir(directory, { recursive: true });
    for (const [name, text] of files) {
      await writeTextFileAtomic(`${directory}/${name}`, text);
      const at = new Date(builtAt);
      await utimes(`${directory}/${name}`, at, at);
    }
  });
}

/** One pull request's state as the round before the next server review.
 * Returns false when the server has a round of its own, which is newer. */
function importPull(repo: string, prNumber: number, state: PullState): boolean {
  const last = latestPostedReview(repo, prNumber);
  if (
    last &&
    (last.trigger !== IMPORT_TRIGGER || last.head_sha === state.headSha)
  ) {
    return false;
  }
  const db = getAppDb();
  db.exec("BEGIN");
  try {
    const subject = getOrCreatePrSubject(repo, prNumber);
    const reviewId = crypto.randomUUID();
    insertReview({
      id: reviewId,
      repo,
      prNumber,
      jobId: IMPORT_TRIGGER,
      headSha: state.headSha,
      baseSha: "",
      scope: "whole-pr",
      model: "serverless",
      trigger: IMPORT_TRIGGER,
      round: (last?.round ?? 0) + 1,
      subjectId: subject.id,
      guideBuiltAt: state.guideBuiltAt,
    });
    for (const finding of state.findings) {
      insertFinding({
        id: crypto.randomUUID(),
        reviewId,
        severity: finding.severity,
        path: finding.path ?? undefined,
        lineFrom: finding.lineFrom ?? undefined,
        lineTo: finding.lineTo ?? undefined,
        title: finding.title,
        bodyMd: redact(finding.bodyMd),
        anchorText: finding.anchorText,
        state: finding.state,
        referencesJson: JSON.stringify(finding.references ?? []),
        firstSeenReviewId: reviewId,
      });
    }
    const count = (value: string) =>
      state.findings.filter((finding) => finding.state === value).length;
    // The server spent nothing on this round.
    setReviewStatus(reviewId, "posted", {
      findings_count: state.findings.length,
      open_count: count("open"),
      closed_count: count("closed"),
      cost: 0,
      cost_status: "known",
    });
    saveSubjectRevision({
      subjectId: subject.id,
      reviewId,
      // `restorePatches` puts the patch back when it has not changed.
      files: state.files.map(({ patchHash, ...file }) => ({
        ...file,
        patch: patchHash,
      })),
      visiblePaths: state.visiblePaths,
      guideBuiltAt: state.guideBuiltAt,
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return true;
}

/** app.db must be open. Everything is read before anything is written, so a
 * branch that cannot be read leaves the store as it was. */
export async function importState(
  client: GitHubClient,
  repo: string,
): Promise<ImportResult> {
  const blobs = await branchFiles(client, repo);
  const guides = new Map<string, string>();
  const pulls = new Map<number, PullState>();
  const unreadable: string[] = [];
  // From the file list, so an oversized branch costs no downloads. Every pull
  // file counts, because one too large to read is still listed as unreadable.
  const listed = blobs.filter((blob) => PULL_FILE.test(blob.path));
  if (listed.length > MAX_PULL_FILES) {
    throw unreadableBranch(
      `it has more than ${MAX_PULL_FILES} pull request files.`,
    );
  }
  const bytes = listed
    .filter((blob) => blob.size <= MAX_PULL_STATE_BYTES)
    .reduce((sum, blob) => sum + blob.size, 0);
  if (bytes > MAX_PULLS_BYTES) {
    throw unreadableBranch("its pull request files are larger than 64 MiB.");
  }
  for (const blob of blobs) {
    if (STATE_FILES.includes(blob.path)) {
      if (blob.size > MAX_GUIDE_BYTES) {
        throw unreadableBranch(`${blob.path} is larger than 4 MiB.`);
      }
      guides.set(blob.path, await blobText(client, repo, blob));
      continue;
    }
    const number = PULL_FILE.exec(blob.path)?.[1];
    if (number === undefined) continue;
    const state =
      blob.size <= MAX_PULL_STATE_BYTES
        ? parsePullState(await blobText(client, repo, blob))
        : null;
    if (state) pulls.set(Number(number), state);
    else unreadable.push(blob.path);
  }

  const result: ImportResult = {
    guides: [],
    keptNewerGuides: false,
    imported: [],
    skipped: [],
    unreadable,
  };
  const builtAt = builtAtOf(guides);
  const serverBuiltAt = getRepo(repo)?.knowledge_built_at;
  registerCliRepo(repo);
  if (guides.size > 0) {
    // Without a time in the branch, any guides the server built stay.
    if (
      serverBuiltAt &&
      (!builtAt || Date.parse(serverBuiltAt) > Date.parse(builtAt))
    ) {
      result.keptNewerGuides = true;
    } else {
      const at = builtAt ?? new Date().toISOString();
      await writeGuides(repo, guides, at);
      // The time `init` wrote, not now: a later time reads as a rebuild, and
      // the first review would drop the imported findings.
      getAppDb()
        .prepare(`UPDATE repos SET knowledge_built_at = ? WHERE full_name = ?`)
        .run(at, repo);
      result.guides = [...guides.keys()].sort();
    }
  }
  for (const [prNumber, state] of [...pulls].sort((a, b) => a[0] - b[0])) {
    const done = importPull(repo, prNumber, state);
    (done ? result.imported : result.skipped).push(prNumber);
  }
  return result;
}
