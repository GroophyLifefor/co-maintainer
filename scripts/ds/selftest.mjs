// The audits must be able to fail. This runs them against small sites: a clean page must pass every audit
// that matters, a broken page and an empty folder must fail. CI runs it before the
// real audit, so an audit that went blind turns CI red instead of green.
//
//   node scripts/ds/selftest.mjs
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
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
  spawnSync(
    process.execPath,
    [
      here(audit),
      audit === "check-docs-source.mjs" ? `--docs=${root}` : `--root=${root}`,
    ],
    { encoding: "utf8" },
  );

// The layout audit: each broken fixture is red on its own rule and the fixed copy of it is green.
let blind = 0;
for (const rule of [
  "card-edge",
  "overlap",
  "select-value",
  "bar-baseline",
  "wrap-fragments",
]) {
  for (const [copy, want] of [
    ["broken", 1],
    ["fixed", 0],
  ]) {
    const r = run("check-layout.mjs", here(`fixtures/layout/${rule}-${copy}`));
    const ok =
      r.status === want && (!want || r.stdout.includes(`\n[${rule}] `));
    console.log(
      `${ok ? "ok  " : "FAIL"} check-layout.mjs: the ${copy} ${rule} page (exit ${r.status}, wanted ${want})`,
    );
    if (!ok) {
      blind += 1;
      console.log(`${r.stdout}${r.stderr}`);
    }
  }
}
// Every folder made here, so the cleanup at the end also covers a setup that failed halfway.
const made = [];
process.on("exit", () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

// An empty folder: an audit that looked at zero pages must be red, and say that this is why.
const empty = mkdtempSync(join(tmpdir(), "ds-empty-"));
made.push(empty);
for (const audit of [
  "check-layout.mjs",
  "check-ds.mjs",
  "check-mocks.mjs",
  "check-docs-source.mjs",
]) {
  const r = run(audit, empty);
  const ok = r.status === 1 && r.stdout.includes("zero pages");
  console.log(
    `${ok ? "ok  " : "FAIL"} ${audit}: zero pages fails (exit ${r.status}, wanted 1)`,
  );
  if (!ok) {
    blind += 1;
    console.log(`${r.stdout}${r.stderr}`);
  }
}
if (blind) process.exitCode = 1;

// The cases below are built from a page of the site, which lives in the website repository.
if (!existsSync(site)) {
  console.log("no site/ folder: the cases built from the site are left out");
  process.exit();
}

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
// The same left edge bar on a LEGACY page (a page the colour and font checks leave alone): the ban holds there too.
const BORDER = ["border-left:", "2px solid var(--accent)"].join(" ");
const legacyBar = makeSite("");
mkdirSync(join(legacyBar, "vs"));
writeFileSync(join(legacyBar, "vs", "x.html"), page(`.page p { ${BORDER}; }`));
// The docs source (docs/): a folder with one style sheet. A 1px divider is fine, a 2px left border or any inset side
// shadow is not.
const docsDir = (css) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-self-docs-"));
  made.push(dir);
  writeFileSync(join(dir, "site.css"), css);
  return dir;
};
const docsDivider = docsDir(".toc { border-left: 1px solid #ccc; }");
const docsBorder = docsDir(`.toc a { ${BORDER}; }`);
const docsAccent = docsDir(".toc a { border-left: 1px solid #0a7cff; }");
const docsEm = docsDir(".toc a { border-left: 0.0625em solid #ccc; }");
const docsInline = docsDir(".toc a { border-inline: 2px solid var(--blue); }");
const docsBar = docsDir(`.cmd { ${BAR}; }`);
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
  ["check-mocks.mjs", legacyBar, 1, "a LEGACY page with a left border fails"],
  ["check-docs-source.mjs", docsDivider, 0, "a 1px divider in docs/ passes"],
  ["check-docs-source.mjs", docsBorder, 1, "a 2px left border in docs/ fails"],
  [
    "check-docs-source.mjs",
    docsAccent,
    1,
    "a 1px accent left border in docs/ fails",
  ],
  ["check-docs-source.mjs", docsEm, 1, "an em wide left border in docs/ fails"],
  [
    "check-docs-source.mjs",
    docsInline,
    1,
    "a 2px border-inline in docs/ fails",
  ],
  ["check-docs-source.mjs", docsBar, 1, "an inset side shadow in docs/ fails"],
  ["check-mocks.mjs", raw, 1, "a page with a raw color fails"],
  [
    "check-ds.mjs",
    raw,
    1,
    "a page with a raw color fails the design system audit",
  ],
  ["check-mocks.mjs", short, 1, "#123 in a style block fails"],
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
