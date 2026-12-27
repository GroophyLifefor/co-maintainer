/** A pull request can ship a symlink that points outside its repository. The
 * clone and every worktree made from it must hold such a link as a plain file
 * whose text is the target, so nothing that reads the checkout (a codegraph
 * tool, a file read) follows it to a file outside the tree. Runs real git
 * against a local repository standing in for GitHub. */
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cloneDir } from "../config.ts";
import { ensureWorktree, runCommand } from "./checkout.ts";
import type { Run } from "./checkout.ts";
import { isolateTestFile } from "../testing/locations.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";

isolateTestFile();

const SECRET = "secret outside the repository";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/** A repository whose only commit holds `link`, a symlink to a file outside
 * it. Returns the repository and the link's target. */
function repositoryWithOutsideLink(root: string): {
  source: string;
  target: string;
} {
  const target = join(root, "outside.txt");
  writeFileSync(target, SECRET);
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  git(source, "config", "core.symlinks", "true");
  symlinkSync(target, join(source, "link"));
  writeFileSync(join(source, "README.md"), "fixture\n");
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "a link to a file outside");
  return { source, target };
}

function assertPlainFile(path: string, target: string): void {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink()) {
    throw new Error(`${path} was checked out as a symlink`);
  }
  if (!entry.isFile()) throw new Error(`${path} is not a file`);
  const text = readFileSync(path, "utf8");
  if (text.includes(SECRET)) {
    throw new Error(`${path} reads the file outside the repository`);
  }
  if (text !== target) throw new Error(`${path} holds ${JSON.stringify(text)}`);
}

test(
  "a checkout of a repository with a symlink to an outside file gives a plain file, not a link",
  { skip: process.platform === "win32" },
  async (t) => {
    // Each cleanup is registered as soon as its resource exists and runs on
    // its own, so a failure in one never skips the other.
    const root = tempDirSync();
    t.after(() => removePath(root, { recursive: true }));
    const prev = getEnv("CM_CLONES_DIR");
    t.after(() => {
      if (prev === undefined) deleteEnv("CM_CLONES_DIR");
      else setEnv("CM_CLONES_DIR", prev);
    });
    setEnv("CM_CLONES_DIR", join(root, "clones"));
    const { source, target } = repositoryWithOutsideLink(root);
    const sha = git(source, "rev-parse", "HEAD");
    const repo = `symlink-test/${crypto.randomUUID()}`;
    // The clone goes to GitHub. Point it at the local repository instead:
    // every other argument, the guards included, reaches git unchanged.
    const run: Run = (command, args, cwd, env) =>
      runCommand(
        command,
        args.map((arg) =>
          arg === `https://github.com/${repo}` ? `file://${source}` : arg,
        ),
        cwd,
        env,
      );
    const worktree = await ensureWorktree(repo, 1, sha, run);
    assertPlainFile(join(cloneDir(repo), "link"), target);
    assertPlainFile(join(worktree, "link"), target);
  },
);
