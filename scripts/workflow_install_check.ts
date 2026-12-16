/** Finds workflow steps that run `node <file>` before the job installed the
 * npm packages that file needs.
 *
 * CI always runs `npm ci`, so a script that imports `marked` works there. A
 * workflow that runs only on main (deploy-site) and forgets `npm ci` then
 * fails after the merge (0.7.49, IndexNow step). The test next to this file
 * reads every workflow and fails on a pull request instead.
 *
 * A file "needs the install" when it, or a file it imports by a relative
 * path, imports a package listed in package.json. A job is covered when an
 * `npm ci` or `npm install` step comes before the node step. Comment lines
 * and the end of a line after ` #` are ignored, so a comment that mentions
 * `npm ci` does not count. */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type MissingInstall = {
  job: string;
  step: string;
  file: string;
  packages: string[];
};

const IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)["']([^"']+)["']/g;

function packageNames(packageJson: string): Set<string> {
  const pkg = JSON.parse(packageJson) as Record<string, unknown>;
  const names = new Set<string>();
  for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys((pkg[key] as object | undefined) ?? {})) {
      names.add(name);
    }
  }
  return names;
}

/** Packages the file needs, following relative imports. */
export function neededPackages(
  file: string,
  known: Set<string>,
  seen = new Set<string>(),
): string[] {
  if (seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  const found = new Set<string>();
  for (const match of readFileSync(file, "utf8").matchAll(IMPORT)) {
    const spec = match[1] ?? "";
    if (spec.startsWith(".")) {
      for (const name of neededPackages(
        resolve(dirname(file), spec),
        known,
        seen,
      )) {
        found.add(name);
      }
    } else {
      const parts = spec.split("/");
      const name = spec.startsWith("@")
        ? parts.slice(0, 2).join("/")
        : parts[0];
      if (name && known.has(name)) found.add(name);
    }
  }
  return [...found];
}

/** Each job of a workflow file: its name and its lines without comments. */
function jobsOf(workflow: string): { name: string; lines: string[] }[] {
  const jobs: { name: string; lines: string[] }[] = [];
  let inJobs = false;
  for (const line of workflow.split("\n")) {
    if (/^jobs:\s*$/.test(line)) inJobs = true;
    else if (/^\S/.test(line)) inJobs = false;
    if (!inJobs) continue;
    const head = /^ {2}([\w-]+):\s*$/.exec(line);
    if (head) jobs.push({ name: head[1] ?? "", lines: [] });
    else if (!/^\s*#/.test(line)) {
      jobs.at(-1)?.lines.push(line.replace(/\s#.*$/, ""));
    }
  }
  return jobs;
}

/** The workflow text, checked against the repository at `root`. */
export function missingInstalls(
  workflow: string,
  root: string,
): MissingInstall[] {
  const known = packageNames(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  const missing: MissingInstall[] = [];
  for (const job of jobsOf(workflow)) {
    let installed = false;
    for (const line of job.lines) {
      if (/\bnpm (ci|install|i)\b/.test(line)) installed = true;
      for (const run of line.matchAll(/\bnode\s+([\w./-]+\.(?:ts|mjs|js))/g)) {
        const file = run[1] ?? "";
        const packages = neededPackages(resolve(root, file), known);
        if (!installed && packages.length > 0) {
          missing.push({ job: job.name, step: line.trim(), file, packages });
        }
      }
    }
  }
  return missing;
}
