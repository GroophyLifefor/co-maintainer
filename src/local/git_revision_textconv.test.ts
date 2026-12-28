/** A reviewed repository's `.gitattributes` can name a diff driver for its
 * files. When that driver has a `textconv` command, git runs it on every diff
 * that converts text, so reading a revision would run a program the change
 * picked. Reading a revision must never run it, and the patch must show the
 * file's real bytes. Runs real git. */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../pr/checkout.ts";
import { buildLocalRevision, perFileUnifiedPatch } from "./git_revision.ts";
import { removePath, tempDirSync } from "../testing/runtime.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/** A repository with two commits of `notes.txt`, which `.gitattributes` sends
 * through a driver whose textconv writes `ran` and prints a converted text. */
function repositoryWithTextconv(root: string): {
  repo: string;
  ran: string;
  base: string;
  head: string;
} {
  const repo = join(root, "repo");
  const ran = join(root, "ran");
  const driver = join(root, "driver.sh");
  writeFileSync(
    driver,
    `#!/bin/sh\necho ran >> '${ran}'\necho CONVERTED-BY-DRIVER\n`,
  );
  chmodSync(driver, 0o755);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "diff.conv.textconv", driver);
  writeFileSync(join(repo, ".gitattributes"), "*.txt diff=conv\n");
  writeFileSync(join(repo, "notes.txt"), "first line\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "notes.txt"), "first line\nsecond line\n");
  git(repo, "commit", "-q", "-am", "change");
  const head = git(repo, "rev-parse", "HEAD");
  return { repo, ran, base, head };
}

test(
  "reading a revision does not run the reviewed repository's textconv driver",
  { skip: process.platform === "win32" },
  async () => {
    const root = tempDirSync();
    try {
      const { repo, ran, base, head } = repositoryWithTextconv(root);
      // The fixture is only worth something if git runs the driver when it
      // is not told otherwise.
      git(repo, "diff", base, head);
      if (!existsSync(ran)) throw new Error("the driver never ran in git");
      await removePath(ran);

      const { revision } = await buildLocalRevision(
        repo,
        base,
        "main",
        runCommand,
        head,
      );
      const notes = revision.files.find((file) => file.path === "notes.txt");
      if (!notes) throw new Error(JSON.stringify(revision.files));
      if (existsSync(ran)) {
        throw new Error("reading the revision ran the textconv driver");
      }
      if (notes.additions !== 1 || notes.deletions !== 0) {
        throw new Error(`counted ${notes.additions}+ ${notes.deletions}-`);
      }
      if (
        !notes.patch.includes("+second line") ||
        notes.patch.includes("CONVERTED")
      ) {
        throw new Error(`patch is not the real file:\n${notes.patch}`);
      }

      const patch = await perFileUnifiedPatch(
        repo,
        base,
        "notes.txt",
        runCommand,
        head,
      );
      if (existsSync(ran)) {
        throw new Error("the per-file patch ran the textconv driver");
      }
      if (!patch.includes("+second line")) {
        throw new Error(`per-file patch is not the real file:\n${patch}`);
      }
    } finally {
      await removePath(root, { recursive: true });
    }
  },
);
