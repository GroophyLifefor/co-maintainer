/** The per-PR dist-tag step of publish-beta.yml. The script runs for real
 * against a fake `npm` that records its arguments, so the registry is never
 * touched. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirSync } from "../src/testing/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "beta_pr_tag.sh");

function run(version: string): {
  code: number | null;
  stdout: string;
  calls: string[];
} {
  const dir = tempDirSync({ prefix: "beta-pr-tag-" });
  try {
    const bin = join(dir, "bin");
    const log = join(dir, "npm.log");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "npm"),
      `#!/usr/bin/env bash\necho "$@" >> "${log}"\n`,
    );
    chmodSync(join(bin, "npm"), 0o755);
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, VERSION: version },
    });
    const calls = existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n")
      : [];
    return { code: result.status, stdout: result.stdout, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a beta version gets its pr-<number> tag", () => {
  const r = run("0.7.53-beta.240.1");
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [
    "dist-tag add co-maintainer@0.7.53-beta.240.1 pr-240",
  ]);
});

test("the next beta of the same PR moves the tag to the new version", () => {
  const r = run("0.7.53-beta.240.2");
  assert.deepEqual(r.calls, [
    "dist-tag add co-maintainer@0.7.53-beta.240.2 pr-240",
  ]);
});

test("it never names beta or latest", () => {
  const r = run("0.7.53-beta.7.3");
  assert.ok(r.calls.every((c) => !/\b(latest|beta)$/.test(c)));
});

test("a prerelease of another shape is skipped without an error", () => {
  for (const v of ["0.5.0-beta.1", "1.0.0-rc.1", "0.7.53-beta.x.1", "0.7.53"]) {
    const r = run(v);
    assert.equal(r.code, 0, v);
    assert.deepEqual(r.calls, [], v);
  }
});
