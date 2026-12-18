import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { missingInstalls } from "./workflow_install_check.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflows = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);
const read = (name: string) => readFileSync(workflows + name, "utf8");

test("no workflow runs a node script before it installs the packages the script needs", () => {
  for (const name of readdirSync(workflows).filter((f) => f.endsWith(".yml"))) {
    assert.deepEqual(missingInstalls(read(name), root), [], name);
  }
});

test("deploy-site as it was before 0.7.50, without the install step, is caught", () => {
  const installStep =
    /      # build_docs\.ts[^\n]*\n      - name: Install dependencies\n        run: npm ci\n\n/;
  const text = read("deploy-site.yml");
  assert.match(text, installStep);
  const before = text.replace(installStep, "");
  const [found] = missingInstalls(before, root);
  assert.equal(found?.job, "deploy");
  assert.equal(found?.file, "scripts/build_site.ts");
  assert.ok(found?.packages.includes("marked"));
});

test("a comment that mentions npm ci does not count as the install", () => {
  const text = [
    "jobs:",
    "  deploy:",
    "    steps:",
    "      # run npm ci first",
    "      - run: node scripts/indexnow.ts",
  ].join("\n");
  assert.equal(missingInstalls(text, root).length, 1);
});

test("an inline comment that mentions npm ci does not count as the install", () => {
  const text = [
    "jobs:",
    "  deploy:",
    "    steps:",
    "      - run: node scripts/indexnow.ts # npm ci is missing",
  ].join("\n");
  assert.equal(missingInstalls(text, root).length, 1);
});

test("a script that imports only node modules needs no install", () => {
  const text =
    "jobs:\n  tag:\n    steps:\n      - run: node scripts/tag_release.ts\n";
  assert.deepEqual(missingInstalls(text, root), []);
});
