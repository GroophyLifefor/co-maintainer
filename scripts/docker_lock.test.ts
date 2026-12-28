import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CODEGRAPH_PACKAGE,
  CODEGRAPH_VERSION,
} from "../src/tools/codegraph.ts";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function json(path: string) {
  return JSON.parse(read(path));
}

test("every base image in the Dockerfile is pinned by digest", () => {
  const stages = new Set<string>();
  for (const line of read("Dockerfile").split(/\r?\n/)) {
    const from = /^FROM (\S+)(?: AS (\S+))?/i.exec(line);
    if (!from) continue;
    const [, image, stage] = from;
    if (!stages.has(image!)) {
      assert.match(image!, /^[^@]+:[^@]+@sha256:[0-9a-f]{64}$/);
    }
    if (stage) stages.add(stage);
  }
});

test("the Dockerfile installs from lockfiles without install scripts", () => {
  const dockerfile = read("Dockerfile");
  assert.doesNotMatch(dockerfile, /npm install/);
  assert.equal(dockerfile.match(/npm ci [^\n]*--ignore-scripts/g)?.length, 2);
});

test("the locked codegraph is the version the product is built against", () => {
  const manifest = json("docker/codegraph/package.json");
  const lock = json("docker/codegraph/package-lock.json");
  assert.equal(manifest.dependencies[CODEGRAPH_PACKAGE], CODEGRAPH_VERSION);
  assert.equal(
    lock.packages[`node_modules/${CODEGRAPH_PACKAGE}`].version,
    CODEGRAPH_VERSION,
  );
});

test("the locked pg is inside the peer range", () => {
  const range = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(
    json("package.json").peerDependencies.pg,
  );
  const locked = json("docker/pg/package-lock.json").packages["node_modules/pg"]
    .version;
  assert.equal(json("docker/pg/package.json").dependencies.pg, locked);
  const [major, minor, patch] = locked.split(".").map(Number);
  assert.ok(range, "the peer range is no longer a caret range");
  const [, wantMajor, wantMinor, wantPatch] = range.map(Number);
  assert.equal(major, wantMajor);
  assert.ok(
    minor! > wantMinor! || (minor === wantMinor && patch! >= wantPatch!),
  );
});
