// Runs every design system audit against one root and exits 1 if any of them is red.
//
//   node scripts/ds/run_all.mjs [--root=site-dist | --root=http://127.0.0.1:4400] [paths ...]
//
// Every audit runs even after one fails, so one CI run shows everything that is wrong. Each audit prints how many
// pages it looked at, zero pages is red (see finish() in chrome-cdp.mjs).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const AUDITS = [
  "check-tokens.mjs",
  "check-mocks.mjs",
  "check-docs-source.mjs",
  "check-ds.mjs",
  "check-spacing.mjs",
  "check-icons.mjs",
  "check-wrap.mjs",
  "check-layout.mjs",
  "check-dead.mjs",
];
const args = process.argv.slice(2);
const red = [];
// check-layout measures the panel's shapes: the docs run (run_docs.mjs, --only=docs/) leaves it out.
const docs = args.includes("--only=docs/");
for (const audit of AUDITS) {
  if (docs && audit === "check-layout.mjs") continue;
  console.log(`\n== ${audit}`);
  // check-tokens reads design/tokens.css and check-docs-source reads docs/, not the root, so they take no arguments here.
  const given = /^check-(tokens|docs-source)\.mjs$/.test(audit) ? [] : args;
  const r = spawnSync(process.execPath, [here(audit), ...given], {
    stdio: "inherit",
  });
  if (r.status !== 0) red.push(audit);
}
console.log(red.length ? `\nred: ${red.join(", ")}` : "\nall audits green");
process.exitCode = red.length ? 1 : 0;
