// The audits must be able to fail. This runs them against small sites: a clean page must pass every audit
// that matters, fixtures/bad (a left edge bar and a raw color) and an empty folder must fail. CI runs it before the
// real audit, so an audit that went blind turns CI red instead of green.
//
//   node scripts/ds/selftest.mjs
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const site = here("../../site");
const run = (audit, root) =>
  spawnSync(process.execPath, [here(audit), `--root=${root}`], {
    encoding: "utf8",
  });

// A tiny site in a temp folder, made from the real page site/ds.html with one more rule. The two bans are written
// from parts, as check-mocks.mjs does, so this file never holds a banned rule as one string and no page ships one.
const BAR = ["box-shadow: inset 3px", "0", "0", "var(--accent)"].join(" ");
const base = readFileSync(join(site, "ds.html"), "utf8");
const page = (css, body = "") => {
  const html = base
    .replace("</head>", `<style>${css}</style></head>`)
    .replace("</main>", `${body}</main>`);
  if ((!css || html.includes(css)) && html.includes(body)) return html;
  throw new Error("site/ds.html has no </head> and </main> for the test page");
};
// Every folder made here, so the cleanup at the end also covers a setup that failed halfway.
const made = [];
process.on("exit", () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
function makeSite(css, body = "") {
  const dir = mkdtempSync(join(tmpdir(), "ds-self-"));
  made.push(dir);
  for (const f of ["tokens.css", "fonts.css"])
    cpSync(join(site, f), join(dir, f));
  writeFileSync(join(dir, "ds.html"), page(css, body));
  return dir;
}
const good = makeSite("");
const bar = makeSite(`.page p { ${BAR}; }`);
const raw = makeSite(".page p { color: #ff0000; }");
// A short hex color in a rule no element matches: only the source scan can see it.
const short = makeSite(".unused { color: #123; }");
// foss/, demo/ and /demo/ are not published: a link to any of them, however written, fails check-dead.
const linkTo = (href) => makeSite("", `<p><a href="${href}">Open</a></p>`);
const unpublished = [
  "foss/index.html",
  "../demo/ent-login.html",
  "/demo/",
  "https://co-maintainer.com/demo/",
].map((href) => [href, linkTo(href)]);
const docsLink = linkTo("https://docs.co-maintainer.com/getting-started.html");
const empty = mkdtempSync(join(tmpdir(), "ds-empty-"));
made.push(empty);
const cases = [
  ["check-mocks.mjs", good, 0, "a clean page passes"],
  ["check-ds.mjs", good, 0, "a clean page passes the design system audit"],
  ["check-mocks.mjs", bar, 1, "a page with an edge bar fails"],
  [
    "check-ds.mjs",
    bar,
    1,
    "a page with an edge bar fails the design system audit",
  ],
  ["check-mocks.mjs", raw, 1, "a page with a raw color fails"],
  [
    "check-ds.mjs",
    raw,
    1,
    "a page with a raw color fails the design system audit",
  ],
  ["check-mocks.mjs", short, 1, "#123 in a style block fails"],
  ["check-mocks.mjs", empty, 1, "zero pages fails"],
  ["check-ds.mjs", empty, 1, "zero pages fails the design system audit"],
  ["check-dead.mjs", good, 0, "a clean page passes the dead control audit"],
  ["check-dead.mjs", docsLink, 0, "a link to the docs site passes"],
  ...unpublished.map(([href, root]) => [
    "check-dead.mjs",
    root,
    1,
    `a link to ${href} fails`,
  ]),
];
const wrong = [];
for (const [audit, root, want, why] of cases) {
  const r = run(audit, root);
  const got = r.status;
  console.log(
    `${got === want ? "ok  " : "FAIL"} ${audit}: ${why} (exit ${got}, wanted ${want})`,
  );
  if (got !== want) wrong.push(`${audit}: ${why}\n${r.stdout}${r.stderr}`);
}
if (wrong.length) {
  console.log(`\n${wrong.join("\n")}`);
  process.exitCode = 1;
}
