/** What a release proves about itself: the SBOM on the GitHub Release, and the
 * SBOM and signature of the Docker image. The shell of the workflows runs for
 * real against fake `git`, `gh`, `npm` and `docker`, so nothing is touched. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirSync } from "../src/testing/runtime.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path: string) =>
  readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");

/** Runs `bash -c script` with the fakes first on PATH, in a folder that holds a
 * package.json of `version`. Every fake call is one line of `calls`. */
function shell(
  script: string,
  fakes: Record<string, string>,
  env: Record<string, string> = {},
  version = "1.2.3",
) {
  const dir = tempDirSync({ prefix: "release-proof-" });
  try {
    const bin = join(dir, "bin");
    const log = join(dir, "calls.log").replaceAll("\\", "/");
    const output = join(dir, "output").replaceAll("\\", "/");
    mkdirSync(bin);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(
        join(bin, name),
        `#!/usr/bin/env bash\necho "${name} $*" >> "$FAKE_LOG"\n${body}\n`,
      );
      chmodSync(join(bin, name), 0o755);
    }
    // Git Bash on Windows puts its own folders before the PATH it is given, so
    // the script sets it again, with `bin` as a POSIX path (/c/...).
    // The paths come from the environment: Bash expands no `$` or backtick in them.
    const posixBin = bin.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1");
    const first = 'export PATH="$FAKE_BIN:$PATH"\n';
    const result = spawnSync(
      "bash",
      ["-eo", "pipefail", "-c", first + script],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_BIN: posixBin,
          FAKE_LOG: log,
          GITHUB_OUTPUT: output,
          ...env,
        },
      },
    );
    const lines = (path: string) =>
      existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
    return {
      code: result.status,
      stdout: result.stdout,
      calls: lines(log),
      output: lines(output),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SBOM_SCRIPT = `bash "${join(root, "scripts/release_sbom.sh").replaceAll("\\", "/")}"`;

function attach(
  options: {
    version?: string;
    tagged?: string;
    assets?: string;
    npm?: string;
  } = {},
) {
  // punctuation: code, the fakes are lines of shell
  return shell(
    SBOM_SCRIPT,
    {
      git: `printf '%s\\trefs/tags/v1.2.3\\n' "${options.tagged ?? "abc"}"`,
      gh: `if [[ "$2" == view ]]; then echo "${options.assets ?? ""}"; fi`,
      npm: options.npm ?? "echo '{}'",
    },
    { GITHUB_SHA: "abc" },
    options.version,
  );
}

const uploads = (calls: string[]) =>
  calls.filter((call) => call.startsWith("gh release upload"));

test("the release of this commit gets the SBOM of the package, without development dependencies", () => {
  const r = attach();
  assert.equal(r.code, 0);
  assert.ok(
    r.calls.includes(
      "npm sbom --sbom-format=cyclonedx --sbom-type=application --omit=dev --package-lock-only",
    ),
  );
  assert.deepEqual(uploads(r.calls), [
    "gh release upload v1.2.3 co-maintainer-1.2.3.cdx.json",
  ]);
});

test("a release of another commit, a beta and an attached SBOM are left alone", () => {
  for (const options of [
    { tagged: "older" },
    { version: "1.2.3-beta.1" },
    { assets: "co-maintainer-1.2.3.cdx.json" },
  ]) {
    const r = attach(options);
    assert.equal(r.code, 0, JSON.stringify(options));
    assert.deepEqual(uploads(r.calls), [], JSON.stringify(options));
  }
});

test("a failing npm sbom fails the step and uploads nothing", () => {
  const r = attach({ npm: "exit 1" });
  assert.notEqual(r.code, 0);
  assert.deepEqual(uploads(r.calls), []);
});

test("npm makes a CycloneDX SBOM from the real lockfile", () => {
  const dir = tempDirSync({ prefix: "release-sbom-" });
  try {
    for (const name of ["package.json", "package-lock.json"]) {
      copyFileSync(join(root, name), join(dir, name));
    }
    const result = spawnSync(
      "npm",
      [
        "sbom",
        "--sbom-format=cyclonedx",
        "--sbom-type=application",
        "--omit=dev",
        "--package-lock-only",
      ],
      { cwd: dir, encoding: "utf8", shell: process.platform === "win32" },
    );
    assert.equal(result.status, 0, result.stderr);
    const sbom = JSON.parse(result.stdout) as {
      bomFormat: string;
      components: { name: string }[];
    };
    assert.equal(sbom.bomFormat, "CycloneDX");
    const { dependencies } = JSON.parse(read("package.json")) as {
      dependencies: Record<string, string>;
    };
    const names = sbom.components.map((component) => component.name);
    for (const name of Object.keys(dependencies)) {
      assert.ok(names.includes(name), name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The `docker` job of a workflow, up to the next job or the end. */
function dockerJob(path: string): string {
  const text = read(path);
  const rest = text.slice(text.indexOf("\n  docker:\n") + 1);
  const next = rest.slice(1).search(/^ {2}[a-z#]/m);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The shell of the step that asks whether the image is already pushed. */
function checkScript(path: string): string {
  const step = dockerJob(path)
    .split("      - name: Skip if this version is already pushed\n")[1]!
    .split(/^ {6}- /m)[0]!;
  return step.split("        run: |\n")[1]!.replaceAll(/^ {10}/gm, "");
}

function check(path: string, pushed: boolean, revision: string) {
  // punctuation: code, the fake docker is a shell case statement
  return shell(
    checkScript(path),
    {
      git: "echo abc",
      docker: `case "$*" in
  "manifest inspect"*) exit ${pushed ? 0 : 1} ;;
  *Labels*) echo "${revision}" ;;
  *Digest*) echo sha256:feed ;;
esac`,
    },
    { IMAGE: "ghcr.io/o/r", VERSION: "1.2.3" },
  );
}

for (const path of [
  ".github/workflows/publish.yml",
  ".github/workflows/publish-beta.yml",
]) {
  test(`${path}: the image is built with an SBOM and its digest is signed`, () => {
    const job = dockerJob(path);
    assert.match(job, /^ {6}id-token: write$/m);
    assert.match(job, /^ {6}attestations: write$/m);
    assert.match(job, /^ {10}sbom: true$/m);
    assert.match(job, /uses: actions\/attest@[0-9a-f]{40} /);
    assert.match(job, /push-to-registry: true/);
    assert.ok(
      job.includes(
        "subject-digest: ${{ steps.build.outputs.digest || steps.check.outputs.digest }}",
      ),
    );
  });

  test(`${path}: a re-run signs only an image built from this commit`, () => {
    const own = check(path, true, "abc");
    assert.equal(own.code, 0);
    assert.ok(own.output.includes("digest=sha256:feed"));
    for (const r of [check(path, true, ""), check(path, true, "older")]) {
      assert.equal(r.code, 0);
      assert.ok(!r.output.some((line) => line.startsWith("digest=")));
    }
    const fresh = check(path, false, "");
    assert.deepEqual(fresh.output, ["revision=abc", "pushed=false"]);
  });
}

test("the beta image is built from the commit the dispatch guard checked", () => {
  assert.match(
    dockerJob(".github/workflows/publish-beta.yml"),
    /^ {10}ref: \$\{\{ needs\.npm\.outputs\.sha \}\}$/m,
  );
  assert.ok(
    read(".github/workflows/publish-beta.yml").includes(
      "sha: ${{ steps.head.outputs.sha }}",
    ),
  );
});
