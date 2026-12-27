// The design audits on the built documentation: the pages scripts/build_docs.ts writes to docs/docs/ from docs/md/.
//
//   node scripts/ds/run_docs.mjs
//
// check-docs (the docs rules) and every audit of run_all.mjs but the panel's check-layout run on docs/ with
// `--only=docs/`: the pages under docs/docs/ (a redirect is not a page), and the style sheets and scripts those pages
// load. The old pages of docs/ (the landing page, the blog, the redirects) are left out. Each audit prints how many
// pages it looked at, and that number is the number of docs pages (28). Every audit runs even after one fails, and any
// red audit is a red run.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const root = here("../../docs");
const args = [`--root=${root}`, "--only=docs/"];
const red = [];
for (const audit of ["check-docs.mjs", "run_all.mjs"]) {
  console.log(`\n== ${audit}`);
  const r = spawnSync(process.execPath, [here(audit), ...args], {
    stdio: "inherit",
  });
  if (r.status !== 0) red.push(audit);
}
console.log(
  red.length ? `\nred: ${red.join(", ")}` : "\nall docs audits green",
);
process.exitCode = red.length ? 1 : 0;
