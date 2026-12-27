/** Stage one of a fork review: `command: prepare-fork` of the action.
 *
 *   node scripts/fork_prepare.ts <output directory>
 *
 * Reads the pull request's changed files from the GitHub API with the run's
 * read-only token and writes them for the workflow artifact. It needs no
 * model key and no checkout, and it runs with nothing installed. */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  FILES_FILE,
  forkFiles,
  PULL_FILE,
  type ForkPull,
} from "../src/local/fork_artifact.ts";

async function main(): Promise<void> {
  const directory = process.argv[2];
  const event = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"),
  );
  const pull = event.pull_request;
  const repo: string = event.repository.full_name;
  if (pull.head.repo?.full_name === repo) {
    const skip =
      "This pull request is not from a fork, so there is nothing to prepare.";
    console.log(`::notice title=co-maintainer::${skip}`);
    return;
  }

  const files: unknown[] = [];
  // GitHub lists at most 3000 files of a pull request, 100 per page.
  for (let page = 1; page <= 30; page++) {
    const response = await fetch(
      `https://api.github.com/repos/${repo}/pulls/${pull.number}/files?per_page=100&page=${page}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        // Covers the body too.
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Could not read the pull request's files: GitHub ${response.status}. The job needs \`pull-requests: read\`.`,
      );
    }
    const batch = (await response.json()) as unknown[];
    files.push(...batch);
    if (batch.length < 100) break;
  }

  mkdirSync(directory, { recursive: true });
  const prepared: ForkPull = { number: pull.number, headSha: pull.head.sha };
  writeFileSync(join(directory, PULL_FILE), JSON.stringify(prepared));
  writeFileSync(join(directory, FILES_FILE), JSON.stringify(forkFiles(files)));
  const note = `Prepared the changed files (${files.length}) for the fork review workflow.`;
  console.log(note);
  // The action uploads the artifact only when this says there is one.
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, "prepared=true\n");
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## co-maintainer review\n\n${note}\n`,
    );
  }
}

await main();
