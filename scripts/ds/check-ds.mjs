// Design system audit for rebranding-mocks: every visible element's COMPUTED style against the rules of
// ui-components (src/tokens.css, src/components/*.ts and the docs in out/site). Runs each page at 1280 and 375 px,
// in the light and the dark theme (data-theme on <html>), in 4 headless Chromes at once (chrome-cdp.mjs).
//
//   node check-ds.mjs [extra URLs ...] [--only=demo/] [--max=40]
//
// Pages: every .html under rebranding-mocks, recursively, plus extra URLs ("demo/ent-repo.html#settings").
// --only keeps the pages whose path starts with the given prefix. --max limits the lines printed per page.
// The last line is the summary: problems per folder. The rules, with the doc page each one comes from:
//
// TYPE (foundations-yazi, components-layout)
//   font-family   only --font-text, --font-display, --font-code. Display only at 24px and up (page titles and
//                 large numbers). Mono never on a button, badge, label, table header or a bare number.
//   font-weight   Geist 400/500/600, Bricolage 700 in the product and 800 on the site, Geist Mono 400.
//   size / line   product pairs 12/16, 13/20, 13/16, 14/20, 16/24, 18/24, 26/32, 28/32. On a site page (no
//                 data-edition, no app shell) page-level headings may use the site sizes: hero 56-96 on 0.92,
//                 section 44-72 on 0.95, subheading 36-40 on 1, intro 16 on 1.55. Buttons, badges, chips and tabs
//                 may set line-height 1 (button.ts, badge.ts, tabs.ts, a known gap on Quality). Code may be 0.92em
//                 (tokens.css, a known gap on Quality).
//   no italics, no all caps or capitalize, no justified text, underline only on links.
// SPACE (foundations-bosluk)
//   margin, padding, row/column gap: 0, 2, 4, 8, 12, 16, 24, 32, 40, 48, 64 (80 and 96 on site pages only).
//   2px only inside a small control (a button, badge, chip, tab, field or label, or text in one line of 13px or
//   less). Negative margins: -1px (a line laid over a line, tabs.ts) or minus a scale value. A gap of 1px draws
//   a divider. Percentages and auto margins are not spaces.
// RADIUS (foundations-kose)
//   FOSS and site: 0, 6, 8, 12, full. Enterprise: 0, 2, 4, full. A radius only on a box with four edges drawn
//   (a fill or a full border).
// SHADOW (foundations-golge)
//   none, --shadow-1 or --shadow-2 (one per layer, none on a card in the page flow is not checked here).
//   Enterprise: none at all.
// LINES (foundations-kose, components-tabs, patterns-odak-ve-klavye)
//   borders 1px, 2px only as the selected tab's underline. An outline at rest is the 2px --accent focus ring.
// COLOR (foundations-renk, foundations-golge)
//   text, background, border, outline, decoration, accent, SVG fill and stroke, shadow and gradient colors:
//   only token values of the theme in force (the page's, or a [data-theme] part's, shadow colors of the shadow
//   tokens too), or a color-mix() written in the mocks' files from tokens only. On a floating layer in Enterprise
//   also the documented 20% Ink line (20% Paper in dark). No fades (opacity): a disabled item is --text-3.
// ICONS (foundations-ikon)
//   a Lucide icon (a 24 unit viewBox) is 16px, 12px in a badge, 20px only below 768px. The logo is not an icon.
// CONTROLS (components-button, components-text-field)
//   a button is 32px high, 26px small, corners 8/6px (Enterprise 4px), never full, a primary button's line is its
//   fill. A text field or select is 32px (a borderless input in a bordered box: the box), 12px at the sides, its
//   value 14px (13px in Geist Mono, the Code style).
// COMPONENTS (components-layout, badge.ts, components-tabs, table.ts, stat.ts, foundations-bosluk)
//   product pages: one page title, 26px/32px (Enterprise Geist 600 or Bricolage 700), its description 4px below
//   (13px Enterprise, 14px FOSS, on 20px), content 32px from the top and 24px from the side (24px and 16px below
//   768px), navbar 56px with a 1px line and the page edge as side padding, sidebar 236px, badge 22px, 8px sides,
//   12px 500, full, a green, amber, red or neutral tone, tab 8px 12px, 13px 500, 4px apart, 2px --text underline
//   only when selected, table header 12px 500 --text-2, 8px above and below, on --surface or --surface-2, stat
//   cards padded 16px and 12px apart (Enterprise, and FOSS below 768px: 12px and 8px).
// FLOATING LAYERS (foundations-golge, foundations-kose): every dialog, menu and the toast, opened here. Enterprise:
//   no shadow, a 1px 20% Ink line, 4px corners, FOSS: a 1px line with --shadow-2 (--shadow-1 for a notification).
//   Scrims 40% Ink, 60% black in dark (--bg at 60% passes as the nearest token). A dialog's content gets every
//   element check while it is open.
// FOCUS (patterns-odak-ve-klavye): every field, button, link, tab and summary, focused after a key press, shows a
//   2px --accent outline 2px outside (or 2px inside) and no glow, no outline at rest.
// HOVER (components-button, components-link): one element of each kind, hovered through the DevTools protocol:
//   token colors, no fade, no shadow in Enterprise, no movement, a button --hover with --line-2, a primary Ink
//   mixed 86% with Paper, a link's underline 2px.
// ALSO (Typography, Link, Murat's rules): letter-spacing only tightening on 16px and up, no cut text (ellipsis,
//   line clamp), no sticky table header, a blue or in-text link underlined at rest, no left or right edge bar, no
//   inset edge shadow, no mono on prose.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SITE_DIR,
  REMOTE,
  pageUrl,
  allPageList,
  sourceFiles,
  flag,
  finish,
  launch,
  sleep,
} from "./chrome-cdp.mjs";

const only = flag("only");
const MAX = Number(flag("max", "60"));
const list = allPageList().filter((p) => !only || p.startsWith(only));

// token names from tokens.css, and every color-mix() the mocks write from tokens alone
const TOKENS_CSS = `${SITE_DIR}/tokens.css`;
const tokText = fs.readFileSync(TOKENS_CSS, "utf8");
const COLOR_TOKENS = [
  ...new Set(
    [
      ...tokText.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))/gi),
    ].map((m) => m[1]),
  ),
];
// an address is a running panel: its own stylesheet is the file the color-mix() calls are in
const PANEL_CSS = fileURLToPath(
  new URL("../../src/server/pages/styles.css", import.meta.url),
);
const files = REMOTE ? [PANEL_CSS] : sourceFiles();
const mixes = new Set();
for (const f of [TOKENS_CSS, ...files]) {
  const t = fs.readFileSync(f, "utf8");
  for (
    let i = t.indexOf("color-mix(");
    i >= 0;
    i = t.indexOf("color-mix(", i + 1)
  ) {
    let depth = 0,
      j = i + 9;
    for (; j < t.length; j += 1) {
      if (t[j] === "(") depth += 1;
      else if (t[j] === ")") {
        depth -= 1;
        if (!depth) break;
      }
    }
    const expr = t.slice(i, j + 1).replace(/\s+/g, " ");
    // built from tokens only: the color space, var(--token), transparent and percentages
    const rest = expr
      .slice(10, -1)
      .replace(/var\((--[\w-]+)\)/g, (a, n) =>
        COLOR_TOKENS.includes(n) ? "" : "X",
      )
      .replace(/\bin (srgb|oklab|oklch|srgb-linear|lab|lch|hsl)\b/, "")
      .replace(/transparent|\d+(\.\d+)?%|[\s,]/g, "");
    if (!rest) mixes.add(expr);
  }
}

const AUDIT = (theme) => `(() => {
const THEME = ${JSON.stringify(theme)}
const COLOR_TOKENS = ${JSON.stringify(COLOR_TOKENS)}
const MIXES = ${JSON.stringify([...mixes])}
const html = document.documentElement;
const ENT = html.getAttribute('data-edition') === 'enterprise';
// a site page has no data-edition and no app shell of its own (a picture of the dashboard inside it does not count)
const SITE = !html.hasAttribute('data-edition') && !document.querySelector('body > .app, body > [data-app], body > aside, body > .shell, body > .layout');
const W = innerWidth;
const out = [];

// ---- colors -------------------------------------------------------------------------------------------------
const parse = (s) => {
  if (!s) return null;
  let m = s.match(/^rgba?\\(([^)]+)\\)$/);
  if (m) { const n = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number); return [n[0], n[1], n[2], n.length > 3 ? n[3] : 1]; }
  m = s.match(/^color\\(srgb ([^)]+)\\)$/);
  if (m) { const n = m[1].split(/[\\s\\/]+/).filter(Boolean).map(Number); return [n[0] * 255, n[1] * 255, n[2] * 255, n.length > 3 ? n[3] : 1]; }
  return null;
};
const probe = (dark) => { const d = document.createElement('div'); if (dark) d.setAttribute('data-theme', 'dark'); d.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'; document.body.appendChild(d); return d; };
const allowedFor = (dark) => {
  const p = probe(dark); const set = [];
  const add = (expr, name) => { p.style.color = ''; p.style.color = expr; const c = parse(getComputedStyle(p).color); if (c) set.push({ c, name }); };
  for (const t of COLOR_TOKENS) add('var(' + t + ')', t);
  for (const m of MIXES) add(m, m.replace(/\\s+/g, ' '));
  p.remove();
  return set;
};
const SETS = { page: allowedFor(false), dark: allowedFor(true) };
// documented values that are not tokens yet (Shadow): Enterprise's floating layer line, 20% Ink or 20% Paper in dark;
// the dialog scrim, 40% Ink or 60% black in dark. Allowed only on a floating layer and on a scrim.
const FLOAT = 'dialog, [role="menu"], [role="dialog"], [role="tooltip"], [popover], .nb-menu, .menu, .pal, .toast, .tip, .popover';
// 20% Paper in dark has no token: 20% of the dark --text (#ece8df), the nearest one, passes too
const darkText = (SETS.dark.find((t) => t.name === '--text') || { c: [243, 239, 230, 1] }).c;
const FLOAT_LINE = { light: [[16, 18, 21, 0.2]], dark: [[243, 239, 230, 0.2], [darkText[0], darkText[1], darkText[2], 0.2]] };
const isDarkAt = (el) => { const zone = el.closest('[data-theme]'); return zone && zone !== html ? zone.getAttribute('data-theme') === 'dark' : THEME === 'dark'; };
// the shadow tokens as computed in the theme in force: their colors are token colors too (tokens.css, dark rgba(0,0,0,.4/.5))
const SHADOWS = { page: (() => { const p = probe(false); const r = ['var(--shadow-1)', 'var(--shadow-2)'].map((v) => { p.style.boxShadow = v; return getComputedStyle(p).boxShadow; }); p.remove(); return r; })(),
  dark: (() => { const p = probe(true); const r = ['var(--shadow-1)', 'var(--shadow-2)'].map((v) => { p.style.boxShadow = v; return getComputedStyle(p).boxShadow; }); p.remove(); return r; })() };
const tokenShadow = (el, v) => { const zone = el.closest('[data-theme]'); const list = zone && zone !== html && zone.getAttribute('data-theme') === 'dark' ? SHADOWS.dark : SHADOWS.page; return list.includes(v); };
const near = (a, b) => Math.abs(a[0] - b[0]) <= 2 && Math.abs(a[1] - b[1]) <= 2 && Math.abs(a[2] - b[2]) <= 2 && Math.abs(a[3] - b[3]) <= 0.02;
const colorOk = (el, s) => {
  const c = parse(s); if (!c || c[3] === 0) return true;
  const zone = el.closest('[data-theme]');
  const set = zone && zone !== html && zone.getAttribute('data-theme') === 'dark' ? SETS.dark : SETS.page;
  if (set.some((t) => near(c, t.c))) return true;
  return ENT && !!el.closest(FLOAT) && FLOAT_LINE[isDarkAt(el) ? 'dark' : 'light'].some((f) => near(c, f));
};
const colorsIn = (s) => (s.match(/rgba?\\([^)]*\\)|color\\(srgb [^)]*\\)/g) || []);

// ---- naming ---------------------------------------------------------------------------------------------------
const name = (el) => {
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.') : (el.className && el.className.baseVal || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.');
  let s = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (cls ? '.' + cls : '');
  const host = el.parentElement && el.parentElement.closest('[id], [class]');
  if (host && host !== document.body) { const hc = typeof host.className === 'string' && host.className.trim() ? '.' + host.className.trim().split(/\\s+/)[0] : host.id ? '#' + host.id : ''; if (hc) s = hc + ' ' + s; }
  const t = (el.getAttribute && (el.getAttribute('aria-label') || '')) || [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').trim() || (el.textContent || '').trim();
  return s + (t ? ' "' + t.replace(/\\s+/g, ' ').slice(0, 28) + '"' : '');
};
const add = (el, prop, value, allowed) => out.push({ el: name(el), prop, value: String(value), allowed });

// ---- scales -------------------------------------------------------------------------------------------------
const SPACE = SITE ? [0, 2, 4, 8, 12, 16, 24, 32, 40, 48, 64, 80, 96] : [0, 2, 4, 8, 12, 16, 24, 32, 40, 48, 64];
const SPACE_TXT = SPACE.filter((v) => v).join(', ');
const PAIRS = { 12: [16], 13: [20, 16], 14: [20], 16: [24], 18: [24], 26: [32], 28: [32] };
const PAIRS_TXT = '12/16, 13/20, 13/16, 14/20, 16/24, 18/24, 26/32, 28/32';
const RADII = ENT ? [0, 2, 4] : [0, 6, 8, 12];
const fam = (s) => { const f = s.toLowerCase(); return f.startsWith('"geist mono"') || f.startsWith('geist mono') ? 'code' : f.startsWith('"geist"') || f.startsWith('geist,') || f === 'geist' ? 'text' : f.startsWith('"bricolage grotesque"') ? 'display' : null; };
const tokenFont = (() => { const p = probe(false); const r = {}; for (const k of ['text', 'display', 'code']) { p.style.fontFamily = 'var(--font-' + k + ')'; r[k] = getComputedStyle(p).fontFamily; } p.remove(); return r; })();
const FONT_OK = new Set(Object.values(tokenFont));

const CONTROL = 'button, .btn, a.btn, [role="button"], input, select, textarea, label, .bdg, .badge, .c-badge, .chip, [role="tab"], .tab, .st-tab, kbd, .qseg, [role="radiogroup"], [role="group"]';
const BUTTON = 'button, a.btn, .btn, [role="button"]';
const FIELD = 'input:not([type]), input[type="text"], input[type="email"], input[type="search"], input[type="number"], input[type="password"], input[type="url"], input[type="tel"], input[type="date"], input[type="time"], input[type="datetime-local"], select';
const LH1 = 'button, .btn, .bdg, .badge, .c-badge, .chip, [role="tab"], .tab, .st-tab, kbd';
const directText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
const px = (v) => (v && v.unit === 'px' ? v.value : v && v.unit === 'number' ? null : null);
const cmap = (el) => { try { return el.computedStyleMap(); } catch { return null; } };

const all = [html, ...document.querySelectorAll('body, body *')];
// ---- element checks: checkEl skips what is not on screen and runs one function per group of rules, in this order
const skipped = (el) => {
  if (/^(SCRIPT|STYLE|HEAD|META|LINK|TITLE|TEMPLATE|NOSCRIPT|BR|WBR|OPTION|OPTGROUP|DEFS|SYMBOL|CLIPPATH|MASK|LINEARGRADIENT|RADIALGRADIENT|STOP|TITLE|DESC)$/i.test(el.tagName)) return true;
  if (el !== html && el !== document.body) {
    if (el.closest('[hidden], dialog:not([open]), template, defs, symbol, [aria-hidden="true"][style*="width:0"]')) return true;
    if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: false })) return true;
    const r = el.getBoundingClientRect(); if (!r.width && !r.height) return true;
  }
  return false;
};

// ---- colors
const checkColors = (el, cs, tag, inSvg, text) => {
  const check = (prop, v) => { if (v && !colorOk(el, v)) add(el, prop, v, 'a token color of the theme in force'); };
  if (!inSvg) {
    check('background-color', cs.backgroundColor);
    for (const c of colorsIn(cs.backgroundImage)) check('background-image', c);
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(cs['border' + side + 'Width']) > 0 && !/none|hidden/.test(cs['border' + side + 'Style'])) check('border-' + side.toLowerCase() + '-color', cs['border' + side + 'Color']);
    if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) check('outline-color', cs.outlineColor);
    if (cs.accentColor && cs.accentColor !== 'auto' && el.matches('input[type="checkbox"], input[type="radio"], input[type="range"], progress')) check('accent-color', cs.accentColor);
    if (!tokenShadow(el, cs.boxShadow)) for (const c of colorsIn(cs.boxShadow)) check('box-shadow color', c);
  }
  if (text || tag === 'text' || tag === 'tspan') check('color', cs.color);
  if (text && cs.textDecorationLine !== 'none') check('text-decoration-color', cs.textDecorationColor);
  if (el instanceof SVGElement && tag !== 'svg' && tag !== 'g') {
    if (cs.fill !== 'none' && !/url\\(/.test(cs.fill) && parseFloat(cs.fillOpacity) > 0 && !/^(svg|g|use|line)$/.test(tag)) check('fill', cs.fill);
    if (cs.stroke !== 'none' && !/url\\(/.test(cs.stroke) && parseFloat(cs.strokeWidth) > 0) check('stroke', cs.stroke);
  }
  for (const pseudo of ['::before', '::after']) {
    const ps = getComputedStyle(el, pseudo);
    if (ps.content === 'none' || ps.content === 'normal' || ps.display === 'none') continue;
    const pc = (prop, v) => { if (v && !colorOk(el, v)) add(el, pseudo + ' ' + prop, v, 'a token color of the theme in force'); };
    pc('background-color', ps.backgroundColor);
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(ps['border' + side + 'Width']) > 0 && !/none|hidden/.test(ps['border' + side + 'Style'])) pc('border-' + side.toLowerCase() + '-color', ps['border' + side + 'Color']);
    if (/^["']./.test(ps.content)) pc('color', ps.color);
    if (!tokenShadow(el, ps.boxShadow)) for (const c of colorsIn(ps.boxShadow)) pc('box-shadow color', c);
  }
};

// an SVG shape or text: only its colors (above) and its text size and font
const checkSvgText = (el, cs, tag, fs) => {
  if (tag === 'text' || tag === 'tspan') {
    if (!(Math.round(fs * 100) / 100 in PAIRS)) add(el, 'font-size (svg text)', cs.fontSize, '12, 13, 14, 16, 18, 26 or 28px');
    if (!FONT_OK.has(cs.fontFamily)) add(el, 'font-family', cs.fontFamily, 'var(--font-text), --font-display or --font-code');
  }
};

// ---- type (only where the element itself holds text)
const checkType = (el, cs, fs) => {
  const f = FONT_OK.has(cs.fontFamily) ? fam(cs.fontFamily) : null;
  if (!f) add(el, 'font-family', cs.fontFamily, 'var(--font-text), var(--font-display) or var(--font-code)');
  const w = Number(cs.fontWeight);
  if (f === 'display') {
    if (fs < 24) add(el, 'font-family', 'display font at ' + cs.fontSize, 'Bricolage Grotesque only at 24px and up: page titles and large numbers (Typography)');
    const okW = SITE ? [700, 800] : [700];
    if (!okW.includes(w)) add(el, 'font-weight', w, 'display ' + okW.join(' or '));
  } else if (f === 'code') {
    if (w !== 400) add(el, 'font-weight', w, 'Geist Mono 400');
    if (el.matches('button, .btn, .bdg, .badge, .c-badge, label, th, .chip, [role="tab"]') || /^[\\s$€£%+\\-−.,0-9]+$/.test(el.textContent.trim())) add(el, 'font-family', 'mono on a ' + (el.matches('th') ? 'table header' : el.matches('label') ? 'label' : /^[\\s$€£%+\\-−.,0-9]+$/.test(el.textContent.trim()) ? 'number' : 'control'), 'labels, numbers, badges and buttons are never mono (Typography)');
  } else if (f === 'text' && ![400, 500, 600].includes(w)) add(el, 'font-weight', w, 'Geist 400, 500 or 600 (emphasis is 600)');

  const m = cmap(el);
  const lhv = m && m.get('line-height');
  let lh = null;
  if (lhv && lhv.unit === 'px') lh = lhv.value; else if (lhv && lhv.unit === 'number') lh = lhv.value * fs; else if (lhv && lhv.unit === 'percent') lh = lhv.value / 100 * fs;
  const r2 = (x) => Math.round(x * 100) / 100;
  const single = el.matches(FIELD) || el.matches('input[type="checkbox"], input[type="radio"]');
  const isCode = f === 'code' && el.matches('code, pre, kbd, samp, code *, pre *');
  // a product part placed on the site (the dashboard picture) keeps its product sizes (Typography, Site sizes)
  const productPart = el.closest('.db, .db-link, [data-product]');
  const siteHead = SITE && !productPart && el.matches('h1, h2, h3, .hx, .hx *, h1 *, h2 *, h3 *') && f === 'display';
  const siteIntro = SITE && r2(fs) === 16 && lh !== null && Math.abs(lh - 24.8) < 0.3;
  let okSize = r2(fs) in PAIRS || (isCode && [11.04, 11.96, 12.88].includes(r2(fs)));
  if (siteHead) okSize = (fs >= 36 && fs <= 96);
  if (!okSize && !siteIntro) add(el, 'font-size', cs.fontSize, siteHead ? 'site heading 36 to 96px' : PAIRS_TXT.replace(/\\/\\d+/g, '').replace(/, (?=\\d+$)/, ' or ') + 'px' + (isCode ? ' (code also 0.92em)' : ''));
  else if (!single && !siteIntro) {
    if (lhv && lhv.toString() === 'normal') add(el, 'line-height', 'normal (' + cs.fontSize + ')', 'a type-scale line height: ' + PAIRS_TXT);
    else if (lh !== null) {
      const L = r2(lh), S = r2(fs);
      let ok = (PAIRS[S] || []).includes(L);
      if (isCode) ok = ok || [16, 20, 24].includes(L) || (PAIRS[13] || []).includes(L);
      if (!ok && el.matches(LH1) && Math.abs(L - S) < 0.5) ok = true; // line-height 1 in button.ts, badge.ts, tabs.ts
      if (!ok && siteHead) ok = [0.92, 0.95, 1].some((k) => Math.abs(L - k * S) < 1);
      // an inline run inside its parent's text sits on the parent's line, which the parent's own check covers
      if (!ok && cs.display === 'inline' && el.parentElement && directText(el.parentElement) && getComputedStyle(el.parentElement).lineHeight === cs.lineHeight) ok = true;
      if (!ok) add(el, 'line-height', cs.lineHeight + ' on ' + cs.fontSize, PAIRS_TXT + (el.matches(LH1) ? ', or 1 on a control' : ''));
    }
  }
  if (cs.fontStyle === 'italic' || cs.fontStyle.startsWith('oblique')) add(el, 'font-style', cs.fontStyle, 'no italics, emphasis is weight 600 (Typography)');
  if (/uppercase|capitalize/.test(cs.textTransform)) add(el, 'text-transform', cs.textTransform, 'sentence case, no all caps (Typography)');
  if (cs.textAlign === 'justify') add(el, 'text-align', 'justify', 'left aligned, never justified (Typography)');
  if (/underline/.test(cs.textDecorationLine) && !el.closest('a, .link, [role="link"]')) add(el, 'text-decoration', cs.textDecorationLine, 'underline is for links only (Typography)');
  // arrows, ticks, crosses and emoji typed as text (Icon: arrows and keys are icons with hidden text, no emoji)
  const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
  const sym = own.match(/[←→↑↓↖↗↘↙⇐⇒⟵⟶›»«‹✓✔✕✖✗✘×★☆⚠]|(?![©®™])\\p{Extended_Pictographic}/u); // © ® ™ are typography, not emoji
  if (sym && !el.closest('pre, code, textarea, .code, kbd')) add(el, 'typed symbol', '"' + sym[0] + '"', 'an icon with hidden text, never a text symbol or emoji (Icon, Button)');
};

// ---- space
const checkSpace = (el, cs, text, fs) => {
  const m = cmap(el);
  if (m) {
    const small = el.closest(CONTROL) || (text && fs <= 13 && el.getBoundingClientRect().height <= 24);
    const val = (prop) => { const v = m.get(prop); if (!v) return null; if (v.unit === 'px') return v.value; if (v.unit === 'percent' && v.value) return v.value + '%'; if (v.unit === 'number' && v.value === 0) return 0; return v.toString(); };
    for (const prop of ['margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'row-gap', 'column-gap']) {
      const v = val(prop);
      if (v === null || v === 'auto' || v === 'normal' || v === 0) continue;
      if (typeof v === 'string') { if (/%$/.test(v)) add(el, prop, v, 'a spacing token (' + SPACE_TXT + 'px)'); continue; }
      const isGap = prop.endsWith('gap');
      if (isGap && !/flex|grid/.test(cs.display)) continue;
      if (isGap && v === 1) continue; // a 1px gap draws a divider
      const a = Math.round(Math.abs(v) * 100) / 100;
      if (v < 0 && (a === 1 || SPACE.includes(a))) continue;
      if (!SPACE.includes(a)) add(el, prop, v + 'px', SPACE_TXT + 'px');
      else if (a === 2 && !small) add(el, prop, '2px', '2px only inside small controls (Spacing)');
    }
  }
};

// ---- radius
const checkRadius = (el, cs, rect) => {
  const rad = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'].map((k) => cs[k]);
  const half = Math.min(rect.width, rect.height) / 2;
  const radOk = (s) => { if (/%/.test(s)) return parseFloat(s) >= 50 || parseFloat(s) === 0; const v = parseFloat(s.split(' ')[0]); return RADII.includes(Math.round(v * 100) / 100) || v >= 999 || (v >= half - 0.5 && v > 0 && half > 0 && v >= 12); };
  const badRad = [...new Set(rad.filter((s) => !radOk(s)))];
  if (badRad.length) add(el, 'border-radius', badRad.join(' '), ENT ? '0, 2px (small), 4px (--r-xs) or full (Radius, Enterprise)' : '0, --r-sm 6px, --r-md 8px, --r-lg 12px or full');
  if (rad.some((s) => parseFloat(s) > 0)) {
    const filled = parse(cs.backgroundColor) && parse(cs.backgroundColor)[3] > 0 || cs.backgroundImage !== 'none';
    const boxed = ['Top', 'Right', 'Bottom', 'Left'].every((s) => parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none');
    const someBorder = ['Top', 'Right', 'Bottom', 'Left'].some((s) => parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none');
    if (!filled && someBorder && !boxed) add(el, 'border-radius', rad.join(' '), 'a radius only on a box with four edges drawn (Radius)');
  }
};

// ---- shadow
const checkShadow = (el, cs) => {
  if (cs.boxShadow !== 'none') {
    if (ENT) add(el, 'box-shadow', cs.boxShadow, 'none: Enterprise has no shadows (Shadow)');
    else {
      if (!tokenShadow(el, cs.boxShadow)) add(el, 'box-shadow', cs.boxShadow, 'none, --shadow-1 or --shadow-2 of the theme in force');
    }
  }
};

// ---- lines
const checkLines = (el, cs) => {
  for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
    const w = parseFloat(cs['border' + side + 'Width']);
    if (!w || /none|hidden/.test(cs['border' + side + 'Style'])) continue;
    if (w === 1) continue;
    const tabLine = w === 2 && side === 'Bottom' && el.matches('[role="tab"], .tab, .st-tab, .tabs a, .tabs button, nav.tabs > *');
    if (!tabLine) add(el, 'border-' + side.toLowerCase() + '-width', cs['border' + side + 'Width'], '1px (2px only under the selected tab)');
  }
  if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && el !== document.activeElement) add(el, 'outline at rest', cs.outlineWidth + ' ' + cs.outlineStyle, 'no outline at rest; the focus ring is 2px --accent on :focus-visible');
};

// ---- icons
const checkIcon = (el, tag, rect) => {
  if (tag === 'svg') {
    const vb = el.getAttribute('viewBox');
    const logo = el.closest('.blk, .brand, .logo, [class*="logo"], [class*="mark"]') || el.querySelector('use[href*="mark"], use[href*="logo"]');
    const icon = !logo && ((vb && vb.trim() === '0 0 24 24') || el.matches('.ic, .icon, .c-icon') || (el.querySelector('use') && !vb));
    if (icon) {
      const w = Math.round(rect.width * 10) / 10, h = Math.round(rect.height * 10) / 10;
      const inBadge = el.closest('.bdg, .badge, .c-badge');
      const okSizes = inBadge ? [12, 16] : W < 768 ? [16, 20] : [16];
      if (w !== h || !okSizes.includes(w)) add(el, 'icon size', w + 'x' + h, okSizes.join(' or ') + 'px (Icon: 16 default, 12 in a badge, 20 in the mobile menu)');
    }
  }
};

// ---- controls
const checkControls = (el, cs, rect) => {
  const rowLike = () => [...el.querySelectorAll('*')].some((c) => !c.closest('svg') && /^(block|grid|flex|list-item|table)/.test(getComputedStyle(c).display) && c.textContent.trim());
  if (el.matches(BUTTON) && !el.matches('[role="tab"], [role="menuitem"], [role="switch"], [role="option"], summary, .link-btn, .tab, .st-tab') && cs.display !== 'inline' && cs.display !== 'contents' && !rowLike()) {
    const h = Math.round(rect.height * 10) / 10;
    if (![26, 32].includes(h)) add(el, 'button height', h + 'px', '32px, or 26px small (Button)');
    // corners (Button, Radius): 8px, 6px small, Enterprise 4px (2px small has no token, so 4px passes too). Never full.
    const rr = parseFloat(cs.borderTopLeftRadius); const boxed = parse(cs.backgroundColor) && parse(cs.backgroundColor)[3] > 0 || parseFloat(cs.borderTopWidth) > 0;
    const okR = ENT ? [2, 4] : h === 26 ? [6] : [8];
    if (boxed && !okR.includes(rr)) add(el, 'button radius', cs.borderTopLeftRadius, okR.join(' or ') + 'px (Button, Radius)');
  } else if (el.matches(FIELD)) {
    // a borderless input inside a bordered box (a search box) is part of that box: the box is the field
    const lined = (x) => { const c = getComputedStyle(x); return ['Top', 'Right', 'Bottom', 'Left'].every((s) => parseFloat(c['border' + s + 'Width']) > 0 && c['border' + s + 'Style'] !== 'none'); };
    const box = lined(el) ? el : el.parentElement && lined(el.parentElement) ? el.parentElement : null;
    if (box) {
      const h = Math.round(box.getBoundingClientRect().height * 10) / 10;
      if (h !== 32) add(box, 'field height', h + 'px', '32px (Text field)');
      const bs = getComputedStyle(box);
      if (box === el && (bs.paddingLeft !== '12px' || bs.paddingRight !== '12px') && !el.matches('select')) add(el, 'field padding', bs.paddingLeft + ' ' + bs.paddingRight, '12px at the sides (Text field)');
    }
    // the value is set in Body, an ID, a URL or a command in Geist Mono takes the Code style, 13px (Text field, Typography)
    const mono = fam(cs.fontFamily) === 'code';
    if (box && cs.fontSize !== (mono ? '13px' : '14px')) add(el, 'field value size', cs.fontSize + (mono ? ' (mono)' : ''), (mono ? '13px, the Code style' : '14px, the Body style') + ' (Text field)');
  }
};

// ---- fades, letter spacing, cut text, sticky headers, links in text, edge bars, mono prose
const checkAlso = (el, cs, tag, text, fs) => {
  const op = parseFloat(cs.opacity);
  if (op > 0 && op < 1) add(el, 'opacity', cs.opacity, 'a token color instead of a fade; a disabled item is --text-3 (Color, Button)');
  if (text && cs.letterSpacing !== 'normal' && parseFloat(cs.letterSpacing) !== 0) {
    const ls = parseFloat(cs.letterSpacing);
    if (ls > 0 || fs < 16) add(el, 'letter-spacing', cs.letterSpacing + ' on ' + cs.fontSize, 'normal; only headings tighten as they grow (Typography)');
  }
  if (cs.textOverflow === 'ellipsis' && /hidden|clip/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1) add(el, 'text cut short', 'ellipsis', 'long names break and stay readable, a text is never cut short (Typography)');
  if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') add(el, 'text cut short', 'line-clamp ' + cs.webkitLineClamp, 'a paragraph is never cut short (Typography)');
  if (tag === 'th' && cs.position === 'sticky') add(el, 'position', 'sticky', 'no sticky table headers in a scroll container');
  // a text link: a link with text in Blue (or Blue deep), or inline in a sentence. Without the line, color alone marks it
  if (tag === 'a' && el.hasAttribute('href') && el.textContent.trim() && !el.matches('.btn, .chip') && !/underline/.test(cs.textDecorationLine)) {
    const zone = el.closest('[data-theme]'); const set = zone && zone !== html && zone.getAttribute('data-theme') === 'dark' ? SETS.dark : SETS.page;
    const blue = set.filter((t) => t.name === '--accent' || t.name === '--accent-strong').some((t) => near(parse(cs.color) || [0, 0, 0, 0], t.c));
    const inText = cs.display === 'inline' && el.parentElement && [...el.parentElement.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 2);
    if (blue || inText) add(el, 'text-decoration', cs.textDecorationLine + (blue ? ' (a blue text link)' : ' (a link in running text)'), 'underlined at rest: 1px, 2px on hover, offset 3px (Link)');
  }
  for (const side of ['Left', 'Right']) {
    const w = parseFloat(cs['border' + side + 'Width']);
    if (!w || /none|hidden/.test(cs['border' + side + 'Style'])) continue;
    const other = side === 'Left' ? 'Right' : 'Left';
    const full = ['Top', 'Bottom', other].every((s) => parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none');
    const lineTok = SETS.page.filter((t) => /^--line/.test(t.name)).some((t) => near(parse(cs['border' + side + 'Color']) || [0, 0, 0, 0], t.c)) || SETS.dark.filter((t) => /^--line/.test(t.name)).some((t) => near(parse(cs['border' + side + 'Color']) || [0, 0, 0, 0], t.c));
    if (!full && (w > 1 || !lineTok)) add(el, 'border-' + side.toLowerCase(), cs['border' + side + 'Width'] + ' ' + cs['border' + side + 'Color'], 'no left or right edge bar (a 1px --line divider only)');
  }
  for (const part of cs.boxShadow.split(/,(?![^(]*\\))/)) if (/inset/.test(part)) { const n = part.replace(/rgba?\\([^)]*\\)|color\\([^)]*\\)/g, '').match(/-?[\\d.]+px/g) || []; if (n[0] && parseFloat(n[0]) !== 0) add(el, 'box-shadow', part.trim(), 'no inset edge bar'); }
  if (text && FONT_OK.has(cs.fontFamily) && fam(cs.fontFamily) === 'code' && !el.closest('pre, textarea, .code, .snippet')) {
    const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').trim();
    const words = t.split(/\\s+/);
    if (words.length >= 5 && /\\b(the|is|are|to|of|and|for|with|when|this|that|your|you|it|was|will|be)\\b/i.test(t) && !/[\\/=<>{}$]|--|\\.\\w+\\(|^[a-z-]+ [a-z-]+ --/.test(t)) add(el, 'font-family', 'mono on prose "' + t.slice(0, 40) + '"', 'mono only for code, commands, IDs and URLs (Typography)');
  }
};

const checkEl = (el) => {
  if (skipped(el)) return;
  const cs = getComputedStyle(el);
  const inSvg = el instanceof SVGElement && el.tagName.toLowerCase() !== 'svg';
  const tag = el.tagName.toLowerCase();
  const text = directText(el) || (el.matches('input, select, textarea, button') && (el.value || el.placeholder || el.textContent.trim()));
  const fs = parseFloat(cs.fontSize);
  checkColors(el, cs, tag, inSvg, text);
  if (inSvg) return checkSvgText(el, cs, tag, fs);
  if (text) checkType(el, cs, fs);
  checkSpace(el, cs, text, fs);
  const rect = el.getBoundingClientRect();
  checkRadius(el, cs, rect);
  checkShadow(el, cs);
  checkLines(el, cs);
  checkIcon(el, tag, rect);
  checkControls(el, cs, rect);
  checkAlso(el, cs, tag, text, fs);
};
for (const el of all) checkEl(el);

// ---- components: the specs on the component pages and in src/components/*.ts (product pages only)
const shown = (el) => el && !el.closest('[hidden], dialog:not([open])') && el.checkVisibility({ checkVisibilityCSS: true }) && el.getBoundingClientRect().width > 0;
const r1 = (x) => Math.round(x * 10) / 10;
if (!SITE) {
  // page header (components-layout): the title 26px on 32px, Geist 600 in Enterprise or Bricolage 700, one per screen;
  // its description 4px below, 13px (Enterprise) or 14px (FOSS) on a 20px line
  const h1s = [...document.querySelectorAll('h1')].filter(shown).filter((h) => !h.closest('dialog'));
  if (h1s.length > 1) add(h1s[1], 'page titles', h1s.length + ' on one screen', 'one page title per screen (Typography)');
  for (const h of h1s) {
    const cs = getComputedStyle(h); const f = fam(cs.fontFamily);
    const okFont = f === 'display' ? cs.fontWeight === '700' : f === 'text' && ENT && cs.fontWeight === '600';
    if (cs.fontSize !== '26px' || cs.lineHeight !== '32px' || !okFont) add(h, 'page title', cs.fontSize + '/' + cs.lineHeight + ' ' + cs.fontWeight + ' ' + (f || cs.fontFamily), '26px/32px, ' + (ENT ? 'Geist 600 (or Bricolage 700)' : 'Bricolage Grotesque 700') + ' (Layout)');
    const d = h.nextElementSibling;
    if (shown(d) && /^(P|DIV|SPAN)$/.test(d.tagName) && directText(d) && !d.querySelector('button, input, select, .btn')) {
      const ds = getComputedStyle(d); const gap = r1(d.getBoundingClientRect().top - h.getBoundingClientRect().bottom);
      const want = ENT ? '13px' : '14px';
      if (ds.fontSize !== want || ds.lineHeight !== '20px' || gap !== 4) add(d, 'page description', ds.fontSize + '/' + ds.lineHeight + ', ' + gap + 'px below the title', want + ' on a 20px line, 4px below the title (Layout)');
    }
  }
  // content padding (components-layout): the first content sits 32px below the navbar and 24px from the content's edge;
  // below 768px 24px and 16px
  const main = [...document.querySelectorAll('main')].filter(shown)[0];
  if (main && document.querySelector('body > aside, .app > aside')) { // the shell with a sidebar; sign-in uses the focus layout
    const first = [...main.querySelectorAll('*')].find((e) => shown(e) && directText(e) && !e.closest('[aria-hidden="true"], .toast, #toasts, dialog, .savebar'));
    if (first) {
      const a = main.getBoundingClientRect(), b = first.getBoundingClientRect();
      const top = W < 768 ? 24 : 32, side = W < 768 ? 16 : 24;
      const dt = r1(b.top - a.top), dl = r1(b.left - a.left);
      if (dt !== top || dl !== side) add(first, 'content padding', dt + 'px from the top, ' + dl + 'px from the side', top + 'px and ' + side + 'px (Layout)');
    }
  }
  // navbar (components-layout): 56px high with a 1px line below, side padding is the page edge, 24px (16px below 544px)
  const nb = [...document.querySelectorAll('body > header, body > .app > header, header.nb')].filter(shown).find((h) => h.getBoundingClientRect().top <= 0.5);
  if (nb) {
    const cs = getComputedStyle(nb); const edge = W < 544 ? 16 : 24;
    if (r1(nb.getBoundingClientRect().height) !== 56) add(nb, 'navbar height', r1(nb.getBoundingClientRect().height) + 'px', '56px (Layout)');
    if (!(parseFloat(cs.borderBottomWidth) === 1 && cs.borderBottomStyle !== 'none' && parse(cs.borderBottomColor) && parse(cs.borderBottomColor)[3] > 0)) add(nb, 'navbar line', cs.borderBottomWidth + ' ' + cs.borderBottomStyle + ' ' + cs.borderBottomColor, 'a 1px line below the navbar (Layout)');
    if (parseFloat(cs.paddingLeft) !== edge || parseFloat(cs.paddingRight) !== edge) add(nb, 'navbar side padding', cs.paddingLeft + ' ' + cs.paddingRight, edge + 'px, the page edge (Layout)');
  }
  // sidebar (components-layout): 236px wide from 768px
  const side = [...document.querySelectorAll('body > aside, .app > aside, aside.side')].filter(shown)[0];
  if (side && W >= 768 && r1(side.getBoundingClientRect().width) !== 236) add(side, 'sidebar width', r1(side.getBoundingClientRect().width) + 'px', '236px (Layout)');
  // badge (badge.ts): 22px high, 8px at the sides, 12px 500, fully round, 4px between dot or icon and label
  // and one of its four tones: --ok on --ok-soft, --warn on --warn-soft, --danger on --danger-soft, --text-2 on
  // --neutral-soft (badge.ts, Color: Blue marks only what can be acted on, and Blue on Sky is under 4.5:1)
  const tok = (set, n) => (set.find((t) => t.name === n) || { c: [-9, -9, -9, -9] }).c;
  for (const b of [...document.querySelectorAll('.bdg, .badge, .c-badge, .rb, .pill')].filter(shown)) {
    const cs = getComputedStyle(b); const h = r1(b.getBoundingClientRect().height);
    const bad = [];
    const set = isDarkAt(b) && b.closest('[data-theme]') !== html && b.closest('[data-theme]') ? SETS.dark : SETS.page;
    const bg = parse(cs.backgroundColor) || [0, 0, 0, 0], fg = parse(cs.color) || [0, 0, 0, 0];
    const tone = [['--ok-soft', '--ok'], ['--warn-soft', '--warn'], ['--danger-soft', '--danger'], ['--neutral-soft', '--text-2']].find(([b2, f2]) => near(bg, tok(set, b2)) && near(fg, tok(set, f2)));
    if (!tone) bad.push('tone ' + cs.color + ' on ' + cs.backgroundColor);
    if (h !== 22) bad.push(h + 'px high');
    if (cs.fontSize !== '12px' || cs.fontWeight !== '500') bad.push(cs.fontSize + ' ' + cs.fontWeight);
    if (cs.paddingLeft !== '8px' || cs.paddingRight !== '8px') bad.push('sides ' + cs.paddingLeft + ' ' + cs.paddingRight);
    if (parseFloat(cs.borderTopLeftRadius) < h / 2) bad.push('radius ' + cs.borderTopLeftRadius);
    if (bad.length) add(b, 'badge', bad.join(', '), '22px high, 8px sides, 12px 500, fully round, a green, amber, red or neutral tone (badge.ts)');
  }
  // tabs (components-tabs): 8px above and below, 12px at the sides, 13px 500, 4px apart, a 2px --text underline on the
  // selected tab only, no corner
  for (const t of [...document.querySelectorAll('[role="tab"], .st-tab, .tab')].filter(shown)) {
    const cs = getComputedStyle(t); const bad = [];
    if (cs.paddingTop !== '8px' || cs.paddingBottom !== '8px' || cs.paddingLeft !== '12px' || cs.paddingRight !== '12px') bad.push('padding ' + cs.padding);
    if (cs.fontSize !== '13px' || cs.fontWeight !== '500') bad.push(cs.fontSize + ' ' + cs.fontWeight);
    const gap = getComputedStyle(t.parentElement).columnGap; if (/flex|grid/.test(getComputedStyle(t.parentElement).display) && gap !== '4px') bad.push(gap + ' apart');
    const sel = t.getAttribute('aria-selected') === 'true' || t.getAttribute('aria-current') === 'page' || t.classList.contains('on');
    const line = parseFloat(cs.borderBottomWidth) === 2 && cs.borderBottomStyle !== 'none' ? parse(cs.borderBottomColor) : null;
    const ink = SETS.page.find((x) => x.name === '--text');
    if (sel && !(line && near(line, ink.c))) bad.push('selected underline ' + cs.borderBottomWidth + ' ' + cs.borderBottomColor);
    if (!sel && line && line[3] > 0) bad.push('an underline at rest');
    if (parseFloat(cs.borderTopLeftRadius) > 0) bad.push('radius ' + cs.borderTopLeftRadius);
    if (bad.length) add(t, 'tab', bad.join(', '), '8px 12px, 13px 500, 4px apart, 2px --text underline when selected (Tabs)');
  }
  // a primary button's line is its fill (button.ts: border-color var(--text))
  for (const b of [...document.querySelectorAll('.btn.pri, .btn.primary, .c-btn.primary')].filter(shown)) {
    const cs = getComputedStyle(b);
    if (parseFloat(cs.borderTopWidth) > 0 && !near(parse(cs.borderTopColor) || [0, 0, 0, 0], parse(cs.backgroundColor) || [1, 1, 1, 1])) add(b, 'primary button line', cs.borderTopColor + ' on ' + cs.backgroundColor, 'the line is the fill (button.ts)');
  }
  // table header (table.ts): 12px 500 --text-2, 8px above and below, 16px at the sides, on --surface (or --surface-2, Color)
  for (const th of [...document.querySelectorAll('th')].filter(shown)) {
    const cs = getComputedStyle(th); const bad = [];
    if (cs.fontSize !== '12px' || cs.fontWeight !== '500') bad.push(cs.fontSize + ' ' + cs.fontWeight);
    if (cs.paddingTop !== '8px' || cs.paddingBottom !== '8px') bad.push('padding ' + cs.paddingTop + ' ' + cs.paddingBottom);
    const text2 = SETS.page.find((x) => x.name === '--text-2');
    if (!near(parse(cs.color), text2.c)) bad.push('color ' + cs.color);
    const bg = parse(cs.backgroundColor);
    if (bg && bg[3] > 0 && !SETS.page.filter((x) => x.name === '--surface' || x.name === '--surface-2').some((x) => near(bg, x.c))) bad.push('background ' + cs.backgroundColor);
    if (bad.length) add(th, 'table header', bad.join(', '), '12px 500 --text-2, 8px above and below, on --surface or --surface-2 (table.ts, Color)');
  }
  // stat cards (stat.ts, Spacing, "Denser in Enterprise"): card padding 16px FOSS, 12px Enterprise, between cards 12px
  // FOSS, 8px Enterprise. Below 768px FOSS takes the same one step tighter values (12 and 8).
  const tight = ENT || W < 768;
  const cardPad = tight ? '12px' : '16px', cardGap = tight ? '8px' : '12px';
  const where = ENT ? 'Enterprise' : W < 768 ? 'FOSS below 768px' : 'FOSS';
  for (const s of [...document.querySelectorAll('.stat, .c-stat')].filter(shown)) {
    const cs = getComputedStyle(s);
    if (cs.paddingTop !== cardPad || cs.paddingLeft !== cardPad || cs.paddingRight !== cardPad || cs.paddingBottom !== cardPad) add(s, 'stat card padding', cs.padding, cardPad + ' (' + where + '; Spacing, stat.ts)');
  }
  for (const g of [...document.querySelectorAll('.stats, .c-stats')].filter(shown)) {
    const cs = getComputedStyle(g);
    if (/flex|grid/.test(cs.display) && g.querySelectorAll(':scope > .stat, :scope > .c-stat').length > 1 && (cs.columnGap !== cardGap || cs.rowGap !== cardGap)) add(g, 'between stat cards', cs.rowGap + ' ' + cs.columnGap, cardGap + ' (' + where + '; Spacing)');
  }
}

// ---- floating layers (Shadow, Radius): a dialog, a menu and a notification, opened here one at a time.
// Enterprise: no shadow, a 1px line of 20% Ink (20% Paper in dark), 4px corners. FOSS: a 1px line with --shadow-2
// (dialog, menu) or --shadow-1 (notification). A dialog's scrim is 40% Ink, 60% black in dark (or --bg at 60%, the
// nearest token: --bg is #0f1114 in dark).
const floatCheck = (el, kind) => {
  const cs = getComputedStyle(el); const bad = [];
  const dark = isDarkAt(el);
  const sides = ['Top', 'Right', 'Bottom', 'Left'];
  const lined = sides.every((s) => parseFloat(cs['border' + s + 'Width']) === 1 && cs['border' + s + 'Style'] !== 'none');
  if (ENT) {
    if (cs.boxShadow !== 'none') bad.push('shadow ' + cs.boxShadow);
    if (!lined || !FLOAT_LINE[dark ? 'dark' : 'light'].some((f) => near(parse(cs.borderTopColor) || [0, 0, 0, 0], f))) bad.push('line ' + cs.borderTopWidth + ' ' + cs.borderTopColor);
    if (parseFloat(cs.borderTopLeftRadius) !== 4) bad.push('radius ' + cs.borderTopLeftRadius);
  } else {
    const p = probe(dark); p.style.boxShadow = kind === 'toast' ? 'var(--shadow-1)' : 'var(--shadow-2)'; const want = getComputedStyle(p).boxShadow; p.remove();
    if (cs.boxShadow !== want) bad.push('shadow ' + cs.boxShadow);
    if (!lined) bad.push('no 1px line');
  }
  if (kind === 'dialog') {
    const b = parse(getComputedStyle(el, '::backdrop').backgroundColor) || [0, 0, 0, 0];
    const ok = dark ? Math.abs(b[3] - 0.6) <= 0.02 && b[0] <= 24 && b[1] <= 24 && b[2] <= 24 : near(b, [16, 18, 21, 0.4]);
    if (!ok) bad.push('scrim ' + getComputedStyle(el, '::backdrop').backgroundColor);
  }
  if (bad.length) add(el, kind, bad.join(', '), ENT ? 'no shadow, a 1px 20% Ink line (20% Paper in dark), 4px corners' + (kind === 'dialog' ? ', scrim 40% Ink (60% black in dark)' : '') + ' (Shadow, Radius)' : 'a 1px line with ' + (kind === 'toast' ? '--shadow-1' : '--shadow-2') + (kind === 'dialog' ? ', scrim 40% Ink (60% black in dark)' : '') + ' (Shadow)');
};
for (const d of document.querySelectorAll('dialog')) {
  if (d.open) { floatCheck(d, 'dialog'); continue; }
  // opened here, the dialog and everything in it get the same element checks as the page
  try { d.showModal(); floatCheck(d, 'dialog'); for (const el of [d, ...d.querySelectorAll('*')]) checkEl(el); } catch { /* a dialog that cannot open here */ } finally { try { d.close(); } catch {} }
}
for (const m of document.querySelectorAll('[role="menu"], .nb-menu')) {
  const was = m.hidden; m.hidden = false;
  if (m.checkVisibility()) floatCheck(m, 'menu');
  m.hidden = was;
}
for (const pal of document.querySelectorAll('.pal')) { const was = pal.hidden; pal.hidden = false; if (pal.checkVisibility()) floatCheck(pal, 'menu'); pal.hidden = was; }
// scrims behind a palette or a drawer: 40% Ink, 60% black in dark (Shadow)
for (const ov of document.querySelectorAll('.pal-ov, .overlay, .nb-ov, .scrim, [data-scrim]')) {
  const was = ov.hidden; const had = ov.classList.contains('on'); ov.hidden = false; ov.classList.add('on');
  const cs = getComputedStyle(ov);
  if (ov.checkVisibility() && cs.position === 'fixed') {
    const b = parse(cs.backgroundColor) || [0, 0, 0, 0]; const dark = isDarkAt(ov);
    const ok = dark ? Math.abs(b[3] - 0.6) <= 0.02 && b[0] <= 24 && b[1] <= 24 && b[2] <= 24 : near(b, [16, 18, 21, 0.4]);
    if (!ok) add(ov, 'scrim', cs.backgroundColor, '40% Ink, 60% black in dark (Shadow)');
  }
  ov.hidden = was; if (!had) ov.classList.remove('on');
}
if (typeof window.toast === 'function') {
  try { window.toast('Design system check'); const t = [...document.querySelectorAll('.toast')].pop(); if (t) { floatCheck(t, 'toast'); t.remove(); } } catch {}
}

// ---- focus: every field, button, link, tab and summary shows the ring, 2px --accent, 2px outside (2px inside
// where its box clips), and nothing else (no glow, no shadow in Enterprise)
// the ring is --accent of the theme in force: a [data-theme="dark"] part of a light page has the dark accent
const ringOf = (el) => { const zone = el.closest('[data-theme]'); const set = zone && zone !== html && zone.getAttribute('data-theme') === 'dark' ? SETS.dark : SETS.page; return set.find((t) => t.name === '--accent'); };
let n = 0;
for (const el of document.querySelectorAll('input:not([type="hidden"]), select, textarea, button, a[href], [role="tab"], summary, [tabindex="0"]')) {
  if (n >= 200) break;
  if (el.closest('[hidden], dialog:not([open])') || !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: false }) || el.disabled) continue;
  const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
  n += 1;
  try { el.focus({ preventScroll: true }); } catch { continue; }
  if (document.activeElement !== el || !el.matches(':focus-visible')) { el.blur(); continue; }
  const cs = getComputedStyle(el);
  const c = parse(cs.outlineColor);
  const ring = ringOf(el);
  const ringOk = (s) => { const k = parse(s.outlineColor); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) === 2 && k && ring && near(k, ring.c) && [2, -2].includes(parseFloat(s.outlineOffset)); };
  // a field drawn as a box around its input and icon (a search box) shows the ring on that box (:focus-within)
  const box = el.matches('input, select, textarea') ? el.closest('label.qbox, .qbox, .pal .in') : null;
  const okRing = ringOk(cs) || (box && box !== el && ringOk(getComputedStyle(box)));
  const hidden = /^(radio|checkbox)$/.test(el.type) && parseFloat(cs.opacity) === 0; // a hidden input shows its ring on its label
  if (!okRing && !hidden) add(el, 'focus ring', cs.outlineStyle === 'none' ? 'none' : cs.outlineWidth + ' ' + cs.outlineStyle + ' ' + cs.outlineColor + ' offset ' + cs.outlineOffset, '2px solid --accent, 2px outside or 2px inside (Focus and keyboard)');
  if (cs.boxShadow !== 'none' && (ENT || !/^0px 0px 0px 0px/.test(cs.boxShadow))) add(el, 'focus box-shadow', cs.boxShadow, ENT ? 'none: Enterprise has no shadows; the ring is the outline' : 'none: the ring is the outline (Focus and keyboard)');
  el.blur();
}
// ---- hover (Button, Link, Color, Shadow): the worker forces :hover on one element of each kind and calls this.
// The hovered state takes token colors, no fade, no shadow in Enterprise, no movement, a default button turns --hover
// with a --line-2 line, a primary one Ink mixed 86% with Paper, a text link's underline grows to 2px.
window.__dsHover = (el) => {
  const start = out.length;
  const cs = getComputedStyle(el);
  const h = (prop, v, allowed) => out.push({ el: name(el), prop: 'hover ' + prop, value: String(v), allowed });
  const chk = (prop, v) => { if (v && !colorOk(el, v)) h(prop, v, 'a token color of the theme in force'); };
  chk('background-color', cs.backgroundColor);
  if (directText(el)) chk('color', cs.color);
  for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(cs['border' + side + 'Width']) > 0 && !/none|hidden/.test(cs['border' + side + 'Style'])) chk('border-' + side.toLowerCase() + '-color', cs['border' + side + 'Color']);
  const op = parseFloat(cs.opacity); if (op > 0 && op < 1) h('opacity', cs.opacity, 'no fade (Button: hover is a --hover fill)');
  if (cs.boxShadow !== 'none' && (ENT || !tokenShadow(el, cs.boxShadow))) h('box-shadow', cs.boxShadow, ENT ? 'none: Enterprise has no shadows' : 'none, --shadow-1 or --shadow-2');
  if (cs.transform !== 'none') h('transform', cs.transform, 'none on hover; only a press moves 1px down (Button)');
  const set = isDarkAt(el) && el.closest('[data-theme]') && el.closest('[data-theme]') !== html ? SETS.dark : SETS.page;
  const T = (n) => (set.find((t) => t.name === n) || { c: [-9, -9, -9, -9] }).c;
  if (el.matches('.btn, .c-btn') && !el.matches('.danger, .danger-out')) {
    const bg = parse(cs.backgroundColor) || [0, 0, 0, 0];
    if (el.matches('.pri, .primary')) {
      const p = probe(isDarkAt(el)); p.style.color = 'color-mix(in srgb, var(--text) 86%, var(--bg))'; const want = parse(getComputedStyle(p).color); p.remove();
      if (!near(bg, want)) h('primary fill', cs.backgroundColor, 'Ink mixed 86% with Paper (Button)');
    } else if (!near(bg, T('--hover'))) h('fill', cs.backgroundColor, '--hover (Button)');
    else if (parseFloat(cs.borderTopWidth) > 0 && !near(parse(cs.borderTopColor) || [0, 0, 0, 0], T('--line-2'))) h('line', cs.borderTopColor, '--line-2 (Button)');
  }
  if (el.tagName === 'A' && /underline/.test(getComputedStyle(el).textDecorationLine) && !el.matches('.btn, .chip')) {
    if (parseFloat(cs.textDecorationThickness) !== 2) h('underline', cs.textDecorationThickness, '2px on hover (Link)');
  }
  return out.slice(start);
};
// the kinds to hover: one element per tag and class list
window.__dsHoverList = () => {
  const seen = new Set(); const list = [];
  for (const el of document.querySelectorAll('button, .btn, a[href], [role="tab"], tr.row-link, summary, .chip, .need')) {
    if (el.closest('[hidden], dialog:not([open])') || !el.checkVisibility({ checkVisibilityCSS: true }) || el.disabled) continue;
    const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
    const sig = el.tagName + '.' + (typeof el.className === 'string' ? el.className.trim().split(/\\s+/).sort().join('.') : '') + (el.closest('nav, aside') ? '@nav' : '') + (/underline/.test(getComputedStyle(el).textDecorationLine) ? '@u' : '');
    if (seen.has(sig)) continue; seen.add(sig);
    el.setAttribute('data-ds-hover', list.length); list.push(list.length);
    if (list.length >= 40) break;
  }
  return list.length;
};
return out;
})()`;

// ---- run --------------------------------------------------------------------------------------------------
// ---- motion (foundations-hareket), read before the audit turns transitions off: a duration is --fast (180ms) or
// --mid (420ms, 200ms in Enterprise), the curve is --ease, only opacity and transform move, and a color may change
// (--fast: hover, color change). Width, height, margin, position, filter and "all" never animate. A looping
// animation (a spinner) is left out.
const MOTION = `(() => {
  const out = []; const ENT = document.documentElement.getAttribute('data-edition') === 'enterprise';
  const DUR = ENT ? [180, 200] : [180, 420];
  const EASE = 'cubic-bezier(0.22, 0.61, 0.24, 1)';
  const PROP = /^(opacity|transform|translate|scale|rotate|color|background-color|background|border-color|border-(top|right|bottom|left)-color|outline-color|text-decoration-color|fill|stroke|visibility)$/;
  const name = (el) => el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
  const seen = new Set();
  const one = (el, pseudo) => {
    const cs = getComputedStyle(el, pseudo || null);
    const tag = name(el) + (pseudo || '');
    const props = cs.transitionProperty.split(', '), durs = cs.transitionDuration.split(', ').map((d) => Math.round(parseFloat(d) * 1000)), tfs = cs.transitionTimingFunction.split(/, (?![^(]*\\))/);
    props.forEach((p, i) => {
      const d = durs[i % durs.length], tf = tfs[i % tfs.length];
      if (!d) return;
      const bad = [];
      if (!PROP.test(p) && !(p === 'box-shadow' && !ENT)) bad.push(p + ' moves'); // a shadow or ring changing color on FOSS does not move
      if (!DUR.includes(d)) bad.push(d + 'ms');
      if (tf !== EASE) bad.push(tf);
      const k = tag + bad.join();
      if (bad.length && !seen.has(k)) { seen.add(k); out.push({ el: tag, prop: 'transition ' + p, value: d + 'ms ' + tf, allowed: 'opacity, transform or a color, in --fast 180ms or --mid ' + DUR[1] + 'ms, on --ease (Motion)' }); }
    });
    if (cs.animationName !== 'none' && cs.animationIterationCount !== 'infinite') {
      const d = Math.round(parseFloat(cs.animationDuration) * 1000);
      if (d && (!DUR.includes(d) || cs.animationTimingFunction !== EASE) && !seen.has(tag + 'anim')) { seen.add(tag + 'anim'); out.push({ el: tag, prop: 'animation ' + cs.animationName, value: d + 'ms ' + cs.animationTimingFunction, allowed: '--fast or --mid on --ease (Motion)' }); }
    }
  };
  for (const el of document.querySelectorAll('body, body *')) { one(el); one(el, '::before'); one(el, '::after'); }
  return out;
})()`;
const tasks = [];
for (const p of list)
  for (const width of [1280, 375])
    for (const theme of ["light", "dark"]) tasks.push({ p, width, theme });
const errors = [];
const found = new Map(); // page -> key -> { line, ctx:Set }
async function worker() {
  const { send, close, onMessage } = await launch({ tag: "ds" });
  let loaded = null;
  onMessage((m) => {
    if (m.method === "Page.loadEventFired" && loaded) {
      loaded();
      loaded = null;
    }
  });
  await send("Page.enable");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true }); // :focus works in a page nobody clicked
  while (tasks.length) {
    const t = tasks.shift();
    await send("Emulation.setDeviceMetricsOverride", {
      width: t.width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: t.width < 768,
    });
    await send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: t.theme },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    });
    await Promise.race([
      new Promise((r) => {
        loaded = r;
        send("Page.navigate", { url: pageUrl(t.p) });
      }),
      sleep(6000),
    ]);
    await sleep(500);
    const motion =
      (
        await send("Runtime.evaluate", {
          expression: MOTION,
          returnByValue: true,
        })
      ).result?.result?.value || [];
    // the theme as the page's own toggle sets it, with transitions off so no color is caught halfway
    await send("Runtime.evaluate", {
      expression: `(() => { const s = document.createElement('style'); s.id = '__ds'; s.textContent = '*,*::before,*::after{transition:none!important}'; document.head.appendChild(s); document.documentElement.setAttribute('data-theme', ${JSON.stringify(t.theme)}); })()`,
    });
    await sleep(150);
    // a key press first, as a keyboard user's: then a focused button matches :focus-visible too
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
    });
    const res = await send("Runtime.evaluate", {
      expression: AUDIT(t.theme),
      returnByValue: true,
    });
    const rows = res.result?.result?.value;
    if (rows) rows.push(...motion);
    if (!rows) {
      const err =
        res.result?.exceptionDetails?.exception?.description || "no result";
      // A page the audit could not read is a problem, not a pass.
      errors.push(`${t.p} ${t.width} ${t.theme}: ${err.split("\n")[0]}`);
      continue;
    }
    // hover: forced through the DevTools protocol on one element of each kind
    const n =
      (
        await send("Runtime.evaluate", {
          expression: "window.__dsHoverList ? window.__dsHoverList() : 0",
          returnByValue: true,
        })
      ).result?.result?.value || 0;
    if (n) {
      await send("DOM.enable");
      await send("CSS.enable");
      const { result: doc } = await send("DOM.getDocument", { depth: 0 });
      for (let i = 0; i < n; i += 1) {
        const q = await send("DOM.querySelector", {
          nodeId: doc.root.nodeId,
          selector: `[data-ds-hover="${i}"]`,
        });
        const nodeId = q.result?.nodeId;
        if (!nodeId) continue;
        await send("CSS.forcePseudoState", {
          nodeId,
          forcedPseudoClasses: ["hover"],
        });
        const hv = await send("Runtime.evaluate", {
          expression: `window.__dsHover(document.querySelector('[data-ds-hover="${i}"]'))`,
          returnByValue: true,
        });
        for (const r of hv.result?.result?.value || []) rows.push(r);
        await send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
      }
    }
    if (!found.has(t.p)) found.set(t.p, new Map());
    const page = found.get(t.p);
    for (const r of rows) {
      const key = `${r.el} | ${r.prop} ${r.value}`;
      if (!page.has(key)) page.set(key, { r, ctx: new Set() });
      page.get(key).ctx.add(`${t.width}${t.theme === "dark" ? "d" : ""}`);
    }
  }
  await close();
}
await Promise.all(Array.from({ length: 4 }, worker));

const folder = (p) =>
  p.includes("/") ? p.split("/")[0] + "/" : p.replace(/[?#].*/, "");
const counts = new Map();
let total = 0;
for (const p of list) {
  const page = found.get(p);
  const n = page ? page.size : 0;
  counts.set(folder(p), (counts.get(folder(p)) || 0) + n);
  total += n;
  if (!n) continue;
  console.log(`\n${p}: ${n}`);
  let shown = 0;
  for (const { r, ctx } of [...page.values()].sort((a, b) =>
    (a.r.prop + a.r.el).localeCompare(b.r.prop + b.r.el),
  )) {
    if (shown++ >= MAX) {
      console.log(`  ... ${n - MAX} more (--max=${n})`);
      break;
    }
    console.log(
      `  ${r.el} | ${r.prop}: ${r.value} | allowed: ${r.allowed} | at ${[...ctx].join(" ")}`,
    );
  }
}
console.log(`\n${list.length} pages, 1280 and 375 px, light and dark`);
if (total)
  console.log(
    `${total} design system problems: ${[...counts]
      .filter(([, n]) => n)
      .map(([f, n]) => `${f} ${n}`)
      .join(", ")}`,
  );
finish("check-ds", list.length, [
  ...(total ? [`${total} design system problems`] : []),
  ...errors,
]);
