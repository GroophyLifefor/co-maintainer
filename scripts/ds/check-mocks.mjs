// Checks for rebranding-mocks: (1) no raw color, no font outside the tokens, no left or right edge bar in the
// CSS, HTML and JS, (2) every local link and asset exists, (3) at 375, 768, 1280 and 1440 px nothing scrolls sideways, (4) at 375 px no box hides content with an invisible
// scroll (a box whose content is wider than itself and that scrolls or clips it, with no sign of it), (5) at 768, 1280 and 1440 px no box with overflow hidden or clip is narrower than its content
// (check-cut.mjs, tables included).
// (3) drives a headless Chrome over the DevTools protocol with Node's own WebSocket.
import fs from "node:fs";
import path from "node:path";
import {
  ROOT,
  pageUrl,
  allPageList,
  sourceFiles,
  sideBarProblems,
  finish,
  launch,
  sleep,
} from "./chrome-cdp.mjs";
import { CUT } from "./check-cut.mjs";

const files = sourceFiles();

// 1. tokens and bans
const problems = [];
for (const f of files) {
  if (path.basename(f) === "tokens.css") continue; // the one file where the color values are written
  if (f.endsWith(".min.js")) continue; // a third-party bundle (Mermaid) is not ours to read for colors
  const text = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rel = path.relative(ROOT, f);
  const isCss = f.endsWith(".css");
  const isScriptData = /application\/json/.test(text);
  // Style blocks and style attributes in a page are style sheet text too, so #123 there is a color.
  const styleRanges = [
    ...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>|\bstyle="([^"]*)"/g),
  ].map((s) => [s.index, s.index + s[0].length]);
  for (const m of text.matchAll(
    /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g,
  )) {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const inStyle =
      isCss || styleRanges.some(([a, b]) => m.index >= a && m.index < b);
    // A style sheet has no links or PR numbers, so #123 there is a color. Elsewhere it may be a link or a PR number.
    if (
      !inStyle &&
      (/href="$|&#$|#\d+$/.test(before) ||
        /^#\d+$/.test(m[0]) ||
        (isScriptData && /^#\d{2,}$/.test(m[0])))
    )
      continue;
    problems.push(
      `${rel}: raw color ${m[0]} near "${before.slice(-30).replace(/\s+/g, " ")}"`,
    );
  }
  for (const m of text.matchAll(/font-family\s*:\s*([^;}"]+)/g))
    if (!/var\(--font-(text|display|code)\)|inherit/.test(m[1]))
      problems.push(`${rel}: font-family ${m[1]}`);
  if (/JetBrains/.test(text)) problems.push(`${rel}: JetBrains Mono`);
}

// The bans on a left or right edge bar apply to every page, the LEGACY ones too.
for (const f of sourceFiles(ROOT, { withLegacy: true })) {
  if (path.basename(f) === "tokens.css") continue;
  problems.push(
    ...sideBarProblems(fs.readFileSync(f, "utf8"), path.relative(ROOT, f)),
  );
}

// 2. links
const htmls = files.filter((f) => f.endsWith(".html"));
let placeholders = 0;
for (const f of htmls) {
  const text = fs.readFileSync(f, "utf8");
  for (const m of text.matchAll(/(?:href|src)="([^"]*)"/g)) {
    const url = m[1];
    if (url === "#") {
      placeholders += 1;
      continue;
    }
    if (/^(https?:|mailto:|#|data:)/.test(url) || /['+]/.test(url)) continue; // a URL built in a script string is not a link
    const target = path.resolve(path.dirname(f), url.split(/[?#]/)[0]);
    if (!fs.existsSync(target))
      problems.push(`${path.relative(ROOT, f)}: dead link ${url}`);
  }
}

// 3. sideways scroll, through the DevTools protocol: every page under ROOT plus the extra URLs given as arguments
const { send, close } = await launch({ tag: "mocks" });
const shown = allPageList();
const MEASURE = `(() => { const w = document.documentElement.clientWidth; const wide = [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > w + 1 && !el.closest(".hs-pre,.diff,.table-card,.side,[aria-hidden],svg"); }).slice(0, 8).map((el) => (el.className && el.className.baseVal === undefined ? el.className : el.tagName) + ':' + Math.round(el.getBoundingClientRect().right)); return { scroll: document.documentElement.scrollWidth, w, wide }; })()`;
// 4. hidden scroll: at 375 px a box with overflow-x auto/scroll/hidden whose content is wider than the box (scrollWidth > clientWidth + 1)
// cuts content off with nothing showing it scrolls. Allowed: table containers (.table-card, .tbl, table, .diff: a table is
// understood to scroll: .table-card, .tbl, table, .pg-tbl, .diff), a box that shows the cut (text-overflow: ellipsis) or
// that shows there is more (a fade at its end: mask-image), a field's own value (input, textarea, select: it scrolls
// with the caret), the hero terminal (.hs-pre), scenes and screens that are pictures (.scene, .view, .hs-term, svg),
// and invisible helpers (under 2px). A Copy button is not a sign that a box scrolls, so it allows nothing.
// Everything else is flagged, code blocks and inline code included: a command or URL wraps (pre-wrap, break at spaces
// and after / or =) so that nothing is hidden, and a Copy button sits beside it where a person would copy it.
const HIDDEN = `(() => { const out = []; for (const el of document.querySelectorAll('body *')) {
  if (el.matches('input,textarea,select') || el.closest('.hs-pre,.diff,.table-card,.tbl,.pg-tbl,table,.scene,.view,.hs-term,svg,[hidden],[aria-hidden=true],dialog:not([open])') || !el.getClientRects().length) continue;
  const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden') continue;
  if (!/auto|scroll|hidden|clip/.test(cs.overflowX) || cs.textOverflow === 'ellipsis' || (cs.maskImage && cs.maskImage !== 'none') || (cs.webkitMaskImage && cs.webkitMaskImage !== 'none')) continue;
  if (el.scrollWidth > el.clientWidth + 1) out.push((el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '')).slice(0, 40) + ' "' + el.textContent.trim().replace(/\\s+/g, ' ').slice(0, 40) + '" ' + el.scrollWidth + ' > ' + el.clientWidth);
} return [...new Set(out)]; })()`;
for (const width of [375, 768, 1280, 1440]) {
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: width < 768,
  });
  for (const p of shown) {
    await send("Page.navigate", { url: pageUrl(p) });
    await sleep(700);
    const { result } = await send("Runtime.evaluate", {
      expression: MEASURE,
      returnByValue: true,
    });
    const v = result.result.value;
    if (v.scroll > v.w + 1)
      problems.push(
        `${p} at ${width}px scrolls sideways (${v.scroll} > ${v.w}) ${v.wide.join(" ")}`,
      );
    if (width === 375) {
      const h = await send("Runtime.evaluate", {
        expression: HIDDEN,
        returnByValue: true,
      });
      for (const line of h.result.result.value || [])
        problems.push(`${p} at 375px: hidden scroll: ${line}`);
    } else {
      // 5. cut off content at the wider widths (check-cut.mjs)
      const c = await send("Runtime.evaluate", {
        expression: CUT,
        returnByValue: true,
      });
      for (const line of c.result.result.value)
        problems.push(`${p} at ${width}px ${line}`);
    }
  }
}
await close();
console.log(
  `${files.length} files, ${placeholders} "#" links waiting for their pages`,
);
finish("check-mocks", shown.length, problems);
