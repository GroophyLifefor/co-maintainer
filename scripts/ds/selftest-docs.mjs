// check-docs must be able to fail. This builds small docs sites in temp folders from scripts/ds/fixtures/docs/ (the two
// pages of the rebrand mock, Docs and Enterprise Docs): the pair as they are must be green, and each broken page
// below breaks exactly one rule and must be red on that rule. An empty folder must be red. A rule with no broken page
// turns this red, so a new rule cannot be added without a fixture. CI runs it next to the other self tests.
//
//   node scripts/ds/selftest-docs.mjs
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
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
const root = here("../..");
const CHECK = here("check-docs.mjs");
const GS = "getting-started";
const ENT = "enterprise";

const made = [];
process.on("exit", () => {
  // each folder on its own, so one that cannot be removed does not leave the rest behind
  for (const d of made) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* a folder still in use */
    }
  }
});
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `docs-self-${tag}-`));
  made.push(d);
  return d;
};

// Edits to a page or an asset. Each one throws if its target is not there, so a fixture can never pass by editing nothing.
const swap = (from, to) => (s) => {
  if (!s.includes(from))
    throw new Error(`fixture: "${from}" is not in the page`);
  return s.replace(from, to);
};
const css = (rules) => swap("</head>", `<style>${rules}</style></head>`);
const js = (code) => swap("</body>", `<script>${code}</script></body>`);
const head = (html) => swap("</head>", `${html}</head>`);
const side = ".dc-side";
const scroll = "body.dc-app .dc-scroll";
const ent = '[data-edition="enterprise"]';

/** The pages that must be green. */
const GOOD = [GS, ENT];

/** The broken pages: [rule, what is broken, page, edits to the page, edits to assets/ files, files to add]. */
// punctuation: code, the page edits are JavaScript and CSS text
const BAD = [
  [
    "page-static",
    "the page scrolls",
    GS,
    css(
      "body.dc-app{height:auto!important;overflow:visible!important}" +
        scroll +
        "{overflow:visible!important}",
    ),
  ],
  [
    "content-scrolls",
    "the content area cannot scroll",
    GS,
    css(`${scroll}{overflow-y:hidden!important}`),
  ],
  [
    "frame-fixed",
    "the left menu sits in the scrolling area",
    ENT,
    js(
      "document.querySelector('.dc-scroll').prepend(document.getElementById('dc-side'))",
    ),
  ],
  [
    "toc-sticky",
    "On this page scrolls away",
    GS,
    css("body.dc-app .dc .pg-toc{position:static!important}"),
  ],
  [
    "nav-links",
    "a GitHub link in the navbar",
    GS,
    js(
      "const a=document.createElement('a');a.href='https://github.com/example/example';a.textContent='GitHub';document.querySelector('.nav .right').prepend(a)",
    ),
  ],
  [
    "nav-links",
    "a Get started button in the navbar",
    ENT,
    js(
      "const a=document.createElement('a');a.className='btn';a.href='#';a.textContent='Get started';document.querySelector('.nav .right').append(a)",
    ),
  ],
  [
    "nav-search",
    "no search button",
    GS,
    js("document.getElementById('cmdk-open').remove()"),
  ],
  [
    "nav-search",
    "the search does not say Ctrl K",
    ENT,
    swap("<kbd>Ctrl K</kbd>", ""),
  ],
  [
    "nav-height",
    "a 64px navbar",
    GS,
    css("body.dc-app .nav .w{height:63px!important}"),
  ],
  [
    "nav-edge",
    "a 32px edge",
    ENT,
    css(
      "body.dc-app .nav .w,body.dc-app main.w{padding-inline:32px!important}",
    ),
  ],
  [
    "nav-edge",
    "a 24px edge on a phone",
    GS,
    css(
      "@media (max-width:543px){body.dc-app .nav .w,body.dc-app main.w{padding-inline:24px!important}}",
    ),
  ],
  [
    "no-footer",
    "a footer",
    GS,
    js(
      "const f=document.createElement('footer');f.textContent='co-maintainer';document.body.append(f)",
    ),
  ],
  [
    "top-space",
    "40px above the content",
    ENT,
    css(`${scroll}{padding-top:40px!important}`),
  ],
  [
    "top-space",
    "32px above the title on a phone",
    GS,
    css(`@media (max-width:767px){${scroll}{padding-top:32px!important}}`),
  ],
  [
    "side-scroll",
    "the left menu cannot scroll",
    GS,
    css(`body.dc-app ${side}{overflow-y:hidden!important}`),
  ],
  [
    "side-scrollbar",
    "the scroll bar always shows",
    ENT,
    css(
      `body.dc-app ${side}{scrollbar-color:var(--line-2) transparent!important}`,
    ),
  ],
  [
    "side-scrollbar",
    "the scroll bar never shows",
    GS,
    css(
      `body.dc-app ${side}:hover,body.dc-app ${side}:focus-within{scrollbar-color:transparent transparent!important}`,
    ),
  ],
  [
    "side-fade",
    "no fade",
    GS,
    css(
      `body.dc-app ${side}::before,body.dc-app ${side}::after{display:none!important}`,
    ),
  ],
  [
    "side-fade",
    "a fade at the end of the list",
    ENT,
    css(`body.dc-app ${side}.end::after{opacity:1!important}`),
  ],
  [
    "side-heading",
    "section names at weight 400",
    GS,
    css(".dc-side-h{font-weight:400!important}"),
  ],
  [
    "side-heading",
    "section names in the muted color",
    ENT,
    css(".dc-side-h{color:var(--text-3)!important}"),
  ],
  [
    "side-gap",
    "16px between sections",
    GS,
    css(
      `@media (min-width:900px){body.dc-app ${side} .dc-side-list{gap:16px!important}}`,
    ),
  ],
  [
    "heading-code",
    "code in a heading drawn as a chip",
    GS,
    js(
      "const c=document.createElement('code');c.textContent='probe';c.style.cssText='font:400 13px/20px monospace';document.querySelector('h1').append(c)",
    ),
  ],
  [
    "diagram",
    "a picture instead of the diagram",
    GS,
    swap(
      /<figure class="dc-mermaid"[\s\S]*?<\/figure>/.exec(
        readFileSync(here(`fixtures/docs/docs/${GS}.html`), "utf8"),
      )[0],
      '<figure class="dc-mermaid"><img alt="Flow" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></figure>',
    ),
  ],
  [
    "diagram",
    "Mermaid is not loaded",
    GS,
    swap('<script src="../assets/mermaid.min.js"></script>', ""),
  ],
  [
    "diagram-tokens",
    "a diagram line in a raw color",
    GS,
    null,
    {
      "docs-mermaid.js": swap(
        'primaryBorderColor: v("--line-2")',
        'primaryBorderColor: "#ff0000"',
      ),
    },
  ],
  [
    "diagram-tokens",
    "a diagram in another font",
    GS,
    null,
    {
      "docs-mermaid.js": swap(
        'fontFamily: v("--font-text")',
        'fontFamily: "Times New Roman"',
      ),
    },
  ],
  [
    "no-third-party",
    "a font stylesheet from another site",
    GS,
    head(
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
    ),
  ],
  [
    "no-third-party",
    "a script from a CDN",
    ENT,
    js(
      "const s=document.createElement('script');s.src='https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js';document.body.append(s)",
    ),
  ],
  [
    "local-assets",
    "Mermaid outside assets/",
    GS,
    swap("../assets/mermaid.min.js", "../vendor/mermaid.min.js"),
    {},
    { "vendor/mermaid.min.js": here("../../docs/assets/mermaid.min.js") },
  ],
  [
    "edition",
    "Enterprise Docs without data-edition",
    ENT,
    swap(' data-edition="enterprise"', ""),
  ],
  [
    "edition",
    "Docs with data-edition=enterprise",
    GS,
    swap('<html lang="en"', '<html lang="en" data-edition="enterprise"'),
  ],
  [
    "enterprise-radius",
    "12px corners",
    ENT,
    css(`${ent} .dc-code{border-radius:12px!important}`),
  ],
  [
    "enterprise-shadow",
    "a shadow on a code block",
    ENT,
    css(`${ent} .dc-code{box-shadow:0 2px 8px rgba(0,0,0,.2)!important}`),
  ],
  [
    "enterprise-shadow",
    "a shadow on the search menu",
    ENT,
    css(`${ent} .cmdk{box-shadow:0 8px 24px rgba(0,0,0,.2)!important}`),
  ],
  [
    "enterprise-layer-line",
    "the search menu has the plain line",
    ENT,
    css(`${ent} .cmdk{border-color:var(--line)!important}`),
  ],
];

/** A docs site in a temp folder: the fixture pages with the site's tokens, fonts and Mermaid beside them. */
function site(pages, { edit = {}, assets = {}, add = {} } = {}) {
  const dir = tmp("site");
  mkdirSync(join(dir, "docs"));
  cpSync(here("fixtures/docs/assets"), join(dir, "assets"), {
    recursive: true,
  });
  // The site's tokens and fonts as they were when the site moved to the
  // private co-maintainer-website repository (19 December 2026).
  cpSync(here("fixtures/docs/site-copy/tokens.css"), join(dir, "tokens.css"));
  cpSync(
    here("fixtures/docs/site-copy/fonts.css"),
    join(dir, "assets/fonts.css"),
  );
  cpSync(here("fixtures/docs/site-copy/fonts"), join(dir, "assets/fonts"), {
    recursive: true,
  });
  cpSync(
    join(root, "docs/assets/mermaid.min.js"),
    join(dir, "assets/mermaid.min.js"),
  );
  for (const p of pages) {
    const from = here(`fixtures/docs/docs/${p}.html`);
    const html = edit[p]
      ? edit[p](readFileSync(from, "utf8"))
      : readFileSync(from, "utf8");
    writeFileSync(join(dir, `docs/${p}.html`), html);
  }
  for (const [name, fn] of Object.entries(assets)) {
    const f = join(dir, "assets", name);
    writeFileSync(f, fn(readFileSync(f, "utf8")));
  }
  for (const [name, src] of Object.entries(add)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    cpSync(src, join(dir, name));
  }
  return dir;
}

const run = (dir) =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, [CHECK, `--root=${dir}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("close", (status) => resolve({ status, out }));
  });

// The rules check-docs has, from the program itself.
const rules = spawnSync(process.execPath, [CHECK, "--list"], {
  encoding: "utf8",
})
  .stdout.trim()
  .split("\n")
  .map((l) => l.split("\t")[0]);

const jobs = [
  {
    name: "the Docs and Enterprise Docs pages of the mock are green",
    dir: site(GOOD),
    want: "green",
  },
  {
    name: "an empty folder is red (zero pages)",
    dir: tmp("empty"),
    want: "zero",
  },
  ...BAD.map(([rule, what, page, edit, assets, add]) => ({
    name: `${rule}: ${what}`,
    rule,
    dir: site([page], { edit: edit ? { [page]: edit } : {}, assets, add }),
    want: "red",
  })),
];

const results = [];
for (let i = 0; i < jobs.length; i += 6)
  results.push(
    ...(await Promise.all(
      jobs.slice(i, i + 6).map(async (j) => ({ j, r: await run(j.dir) })),
    )),
  );

const wrong = [];
for (const { j, r } of results) {
  const hit = [...r.out.matchAll(/^\[([a-z-]+)\]/gm)].map((m) => m[1]);
  const ruleHit = j.rule && hit.includes(j.rule);
  const pages = (/check-docs: (\d+) pages checked/.exec(r.out) || [])[1];
  const ok =
    j.want === "green"
      ? r.status === 0 && pages === "2" && !hit.length
      : j.want === "zero"
        ? r.status === 1 && pages === "0"
        : r.status === 1 && ruleHit;
  const others = [...new Set(hit)].filter((h) => h !== j.rule);
  console.log(
    `${ok ? "ok  " : "FAIL"} ${j.name}${others.length ? ` (also red: ${others.join(", ")})` : ""}`,
  );
  if (!ok) wrong.push(`${j.name}\n${r.out}`);
}
const covered = new Set(BAD.map((b) => b[0]));
for (const id of rules)
  if (!covered.has(id)) {
    console.log(`FAIL ${id}: no broken fixture for this rule`);
    wrong.push(`${id}: no broken fixture`);
  }
for (const id of covered)
  if (!rules.includes(id))
    wrong.push(`${id}: a fixture for a rule check-docs does not have`);
// check-mocks must see content a box cuts off (check-cut.mjs): fixtures/cut/hidden is a table its box hides part of,
// at every width from 768px up, and fixtures/cut/scrolls is the same table in a box that scrolls.
const cut = (kind) =>
  spawnSync(
    process.execPath,
    [here("check-mocks.mjs"), `--root=${here(`fixtures/cut/${kind}`)}`],
    { encoding: "utf8" },
  );
for (const [kind, want] of [
  ["hidden", 1],
  ["scrolls", 0],
]) {
  const r = cut(kind);
  const named = [768, 1280, 1440].every((width) =>
    new RegExp(
      `index\\.html at ${width}px under "Exit codes": \\d+px cut off in div\\.pg-tbl`,
    ).test(r.stdout),
  );
  const ok = r.status === want && named === (want === 1);
  console.log(`${ok ? "ok  " : "FAIL"} cut off content: ${kind} table`);
  if (!ok) wrong.push(`cut/${kind}\n${r.stdout}${r.stderr}`);
}
console.log(
  `\n${rules.length} rules, ${BAD.length} broken pages, ${wrong.length} wrong`,
);
if (wrong.length) {
  console.log(`\n${wrong.join("\n")}`);
  process.exitCode = 1;
}
