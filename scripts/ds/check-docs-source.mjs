// The docs source (docs/: the hand written pages, the built pages and docs/assets/*.css) has no left or right edge
// bar: an inset side shadow at any width, a left or right border wider than 1px. A 1px neutral divider stays, the
// docs layout uses them between the menu and the content. check-mocks.mjs holds the same ban for the site.
//
//   node scripts/ds/check-docs-source.mjs [--docs=<folder>]     default: docs/ of this repository
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flag, finish, sideBarProblems } from "./chrome-cdp.mjs";

const folder = path.resolve(
  flag("docs", fileURLToPath(new URL("../../docs/", import.meta.url))),
);
const files = [];
const walk = (d) => {
  if (!fs.existsSync(d)) return;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) {
      if (e.name !== "md" && e.name !== "node_modules") walk(p);
    } else if (/\.(css|html)$/.test(e.name)) files.push(p);
  }
};
walk(folder);

const problems = files.flatMap((f) =>
  sideBarProblems(fs.readFileSync(f, "utf8"), path.relative(folder, f), {
    maxPx: 1,
  }),
);
finish("check-docs-source", files.length, problems);
