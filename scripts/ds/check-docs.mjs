// Docs audit: the rules for the documentation pages (Docs and Enterprise Docs), measured in Chrome. The rules are the
// same on both kinds of page. The Enterprise rules apply to a page whose navbar says Enterprise Docs.
//
//   node scripts/ds/check-docs.mjs --root=<folder of docs pages>        every .html page under the folder
//   node scripts/ds/check-docs.mjs --root=http://127.0.0.1:4400 /a.html  the given paths of a running server
//   node scripts/ds/check-docs.mjs --root=<folder> --only=docs/          only the pages whose path starts with this
//   node scripts/ds/check-docs.mjs --list                                the rules, one per line (selftest.mjs reads it)
//
// Every problem line starts with the rule it breaks: `[nav-height] docs/enterprise.html: ...`. Zero pages is red.
// Each rule has a broken fixture in selftest.mjs that must turn it red, and a rule without one turns the selftest red.
import fs from "node:fs";
import path from "node:path";
import {
  ROOT,
  REMOTE,
  extraArgs,
  flag,
  pageUrl,
  finish,
  launch,
  sleep,
} from "./chrome-cdp.mjs";

// Measured in the page. `H` is put in front of every expression: a few helpers for finding and measuring elements.
const H = `
const q = (s, r = document) => r.querySelector(s);
const qa = (s, r = document) => [...r.querySelectorAll(s)];
const rect = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
const scroller = () => q('[data-scroll], .dc-scroll');
const side = () => q('.dc-side');
const probe = (css) => { const s = document.createElement('span'); s.style.cssText = css; document.body.append(s); const c = getComputedStyle(s); const out = { color: c.color, font: c.fontFamily, border: c.borderTopColor }; s.remove(); return out; };
const token = (name, prop = 'color') => probe(prop + ':var(' + name + ')').color;
const rendered = (e) => e.getClientRects().length > 0 && !e.closest('svg');
`;

// The one other site a docs page loads from: the page views of the docs domain (scripts/build_docs.ts).
const analytics = (u) => u.startsWith("https://umami.ordu.dev/");

const tolerance = 0.51;
const near = (a, b) => Math.abs(a - b) <= tolerance;
const transparent = (c) =>
  /^(transparent|rgba\([^)]*,\s*0\))$/.test(c) || /\/\s*0\)$/.test(c);

/** One page open in Chrome, and the few things a rule does to it. */
// punctuation: code, the text is JavaScript that runs inside the page in Chrome
async function open(cdp, url) {
  const { send, onMessage } = cdp;
  const requests = [];
  onMessage((m) => {
    if (m.method === "Network.requestWillBeSent")
      requests.push({ url: m.params.request.url, type: m.params.type });
  });
  await send("Network.enable");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Page.navigate", { url });
  const t = {
    requests,
    ev: async (body) => {
      const r = await send("Runtime.evaluate", {
        expression: `(async () => { ${H}\n${body}\n})()`,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.result.exceptionDetails)
        throw new Error(
          r.result.exceptionDetails.exception?.description ||
            r.result.exceptionDetails.text,
        );
      return r.result.result.value;
    },
    view: async (width, height = 700) => {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 768,
      });
      await sleep(150);
    },
    mouse: (x, y) =>
      send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }),
    wheel: (x, y, deltaY) =>
      send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: 0,
        deltaY,
      }),
    ctrlK: async () => {
      const k = {
        modifiers: 2,
        key: "k",
        code: "KeyK",
        windowsVirtualKeyCode: 75,
      };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...k });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...k });
      await sleep(250);
    },
    /** Back to the state a page loads in: scrolled to the top, the menu closed, the light theme, the pointer away. */
    reset: async () => {
      await t.ev(`
        const c = q('#cmdk'); if (c) c.hidden = true;
        const s = q('#cmdk-scrim'); if (s) s.hidden = true;
        document.documentElement.dataset.theme = 'light';
        for (const e of [scroller(), side(), document.scrollingElement]) if (e) e.scrollTop = 0;`);
      await t.mouse(2, 2);
      await sleep(200);
    },
  };
  // The page is ready when it has loaded, its fonts are in, and its diagrams are drawn (or there is no Mermaid).
  for (let i = 0; i < 40; i += 1) {
    await sleep(250);
    const ready = await t
      .ev(
        `await document.fonts.ready;
         return document.readyState === 'complete' && (typeof mermaid === 'undefined' || qa('.mermaid').every((m) => m.querySelector('svg')));`,
      )
      .catch(() => false);
    if (ready) break;
  }
  t.kind = await t.ev(`
    const cur = q('header .menu a[aria-current="page"]');
    return cur ? cur.textContent.trim() : '';`);
  t.enterprise = t.kind === "Enterprise Docs";
  return t;
}

const WIDTHS_EDGE = [
  [1280, 24],
  [544, 24],
  [543, 16],
  [375, 16],
];
// From 900px the title and the left menu's first name start the content, and below it the menu button does (24px above
// it from 768px as well: the mock has no 32px there, and the rule names no width for that band).
const WIDTHS_TOP = [
  [1280, 32],
  [900, 32],
  [767, 24],
  [375, 24],
];
// Below 900px the menu button comes first and the title follows it: the space between them is the content area's top
// space, 32px from 768px and 24px on a phone.
const WIDTHS_TITLE_GAP = [
  [899, 32],
  [768, 32],
  [767, 24],
  [375, 24],
];

/** A window in which the left menu has to scroll: its own content is twice as tall as its box. */
// punctuation: code, the text is JavaScript that runs inside the page in Chrome
async function shortWindow(t) {
  await t.view(1280, 1600);
  const r =
    await t.ev(`// the content's height, not the box's: the box stretches to the window
    const top = rect(side()).t;
    return { content: Math.max(...[...side().children].map((c) => rect(c).b)) - top, chrome: innerHeight - rect(side()).h };`);
  await t.view(1280, Math.round(r.chrome + Math.max(60, r.content / 2)));
  await t.reset();
}

/** Every rule: an id, the rule in a sentence, and `run(t)`, which returns the problems (a list of strings). */
// punctuation: code, the text is JavaScript that runs inside the page in Chrome
export const RULES = [
  {
    id: "page-static",
    text: "the page does not scroll",
    async run(t) {
      const out = [];
      for (const w of [1280, 375]) {
        await t.view(w);
        await t.reset();
        const r = await t.ev(`
          const d = document.scrollingElement;
          scrollTo(0, 500);
          return { over: d.scrollHeight - innerHeight, y: scrollY };`);
        if (r.over > 1 || r.y > 0)
          out.push(
            `the page scrolls at ${w}px (${Math.round(r.over)}px too tall, scrolled to ${r.y})`,
          );
      }
      return out;
    },
  },
  {
    id: "content-scrolls",
    text: "the content area scrolls, and only it",
    async run(t) {
      const out = [];
      for (const w of [1280, 375]) {
        await t.view(w);
        await t.reset();
        const r = await t.ev(`
          const s = scroller();
          if (!s) return { none: true };
          const over = getComputedStyle(s).overflowY;
          const long = s.scrollHeight > s.clientHeight + 1;
          s.scrollTop = 400;
          return { over, long, top: s.scrollTop };`);
        if (r.none) out.push("there is no content area (.dc-scroll)");
        else if (!/^(auto|scroll)$/.test(r.over))
          out.push(`the content area has overflow-y ${r.over} at ${w}px`);
        else if (r.long && r.top < 1)
          out.push(`the content area does not scroll at ${w}px`);
      }
      return out;
    },
  },
  {
    id: "frame-fixed",
    text: "the navbar and the left menu stay where they are while the content scrolls",
    async run(t) {
      const out = [];
      for (const w of [1280, 375]) {
        await t.view(w);
        await t.reset();
        const r = await t.ev(`
          const pick = () => ({ nav: rect(q('header.nav')), side: side() ? rect(side()) : null });
          const a = pick();
          scroller().scrollTop = 400;
          await new Promise((r) => setTimeout(r, 100));
          return { a, b: pick() };`);
        for (const k of ["nav", "side"]) {
          if (!r.a[k]) {
            out.push(`there is no ${k === "nav" ? "navbar" : "left menu"}`);
            continue;
          }
          if (!near(r.a[k].t, r.b[k].t) || !near(r.a[k].l, r.b[k].l))
            out.push(
              `the ${k === "nav" ? "navbar" : "left menu"} moves with the content at ${w}px (top ${Math.round(r.a[k].t)} -> ${Math.round(r.b[k].t)})`,
            );
        }
      }
      return out;
    },
  },
  {
    id: "toc-sticky",
    text: "On this page is in the content area and sticks to its top",
    async run(t) {
      await t.view(1280);
      await t.reset();
      const r = await t.ev(`
        const toc = q('.pg-toc, [aria-label="On this page"]'), s = scroller();
        if (!toc) return { none: true };
        const inside = s.contains(toc), pos = getComputedStyle(toc).position;
        s.scrollTop = 400;
        await new Promise((r) => setTimeout(r, 100));
        const a = rect(toc), b = rect(s);
        // it sticks where the content starts: the content area's own top space is above it
        return { inside, pos, gap: a.t - b.t - parseFloat(getComputedStyle(s).paddingTop), visible: a.b > b.t && a.t < b.b };`);
      if (r.none) return ["there is no On this page list"];
      const out = [];
      if (!r.inside) out.push("On this page is outside the content area");
      if (r.pos !== "sticky")
        out.push(`On this page is position ${r.pos}, not sticky`);
      if (!near(r.gap, 0) || !r.visible)
        out.push(
          `On this page does not stay at the top of the content area after scrolling (${Math.round(r.gap)}px off)`,
        );
      return out;
    },
  },
  {
    id: "nav-links",
    text: "the navbar holds only Docs, Enterprise Docs (once its page exists) and the search (no GitHub, no Get started)",
    async run(t) {
      const r = await t.ev(`
        const h = q('header');
        const own = (e) => e.matches('.brand, .menu a, #cmdk-open, .menu-btn');
        const label = (e) => (e.textContent || e.getAttribute('aria-label') || e.tagName).trim().replace(/\\s+/g, ' ').slice(0, 40);
        return {
          menu: qa('.menu a', h).map((a) => a.textContent.trim()),
          extra: qa('a, button, input, select, [role="button"]', h).filter((e) => !own(e)).map(label),
          banned: qa('a, button', h).filter((e) => /github|get started/i.test(e.textContent + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('href') || ''))).map(label),
        };`);
      const out = [];
      if (!["Docs", "Docs|Enterprise Docs"].includes(r.menu.join("|")))
        out.push(
          `the navbar menu is "${r.menu.join(", ")}", it must be Docs, or Docs and Enterprise Docs`,
        );
      for (const e of r.extra)
        out.push(`the navbar has another control: "${e}"`);
      for (const e of r.banned)
        if (!r.extra.includes(e)) out.push(`the navbar has "${e}"`);
      return out;
    },
  },
  {
    id: "nav-search",
    text: "the navbar search is a Ctrl K search that opens a menu",
    async run(t) {
      await t.view(1280);
      await t.reset();
      const r = await t.ev(`
        const b = q('header #cmdk-open');
        return { has: !!b, text: b ? b.textContent.replace(/\\s+/g, ' ').trim() : '' };`);
      if (!r.has) return ["the navbar has no search button (#cmdk-open)"];
      const out = [];
      if (!/Ctrl K/.test(r.text))
        out.push(`the search button does not say Ctrl K ("${r.text}")`);
      await t.ctrlK();
      const open = await t.ev(
        `const c = q('#cmdk'); return !!c && !c.hidden && c.getClientRects().length > 0;`,
      );
      if (!open) out.push("Ctrl K does not open the search menu (#cmdk)");
      return out;
    },
  },
  {
    id: "nav-height",
    text: "the navbar is 56px high",
    async run(t) {
      const out = [];
      for (const w of [1280, 375]) {
        await t.view(w);
        const h = await t.ev(`return rect(q('header.nav')).h;`);
        if (!near(h, 56))
          out.push(`the navbar is ${h}px high at ${w}px, not 56`);
      }
      return out;
    },
  },
  {
    id: "nav-edge",
    text: "the navbar and the content keep 24px from the edge, 16px below 544px",
    async run(t) {
      const out = [];
      for (const [w, want] of WIDTHS_EDGE) {
        await t.view(w);
        const r = await t.ev(`
          const pad = (e) => { const c = getComputedStyle(e); return [parseFloat(c.paddingLeft), parseFloat(c.paddingRight)]; };
          return { nav: pad(q('header .w')), main: pad(q('main')) };`);
        for (const [k, v] of Object.entries(r))
          if (v.some((x) => !near(x, want)))
            out.push(
              `the ${k} edge is ${v.join(" / ")}px at ${w}px, not ${want}`,
            );
      }
      return out;
    },
  },
  {
    id: "no-footer",
    text: "there is no footer",
    async run(t) {
      const n = await t.ev(
        `return qa('footer, [role="contentinfo"], .foot, .footer, .dc-foot').map((e) => e.tagName.toLowerCase() + (e.className ? '.' + e.className : ''));`,
      );
      return n.map((e) => `the page has a footer (${e})`);
    },
  },
  {
    id: "top-space",
    text: "32px above the content (the title and the left menu), 24px on a phone",
    async run(t) {
      const out = [];
      for (const [w, want] of WIDTHS_TOP) {
        await t.view(w);
        await t.reset();
        const r = await t.ev(`
          const nav = rect(q('header.nav')).b;
          const top = (e) => (e && rendered(e) ? rect(e).t - nav : null);
          return { h1: top(q('h1')), name: top(q('.dc-side-h')), button: top(q('.dc-side-btn')) };`);
        const found =
          w >= 900
            ? [
                ["the title", r.h1],
                ["the left menu's first name", r.name],
              ]
            : [["the left menu button", r.button]];
        for (const [what, v] of found) {
          if (v === null) out.push(`${what} is not on the page at ${w}px`);
          else if (!near(v, want))
            out.push(
              `${what} starts ${v}px under the navbar at ${w}px, not ${want}`,
            );
        }
      }
      for (const [w, want] of WIDTHS_TITLE_GAP) {
        await t.view(w);
        await t.reset();
        const gap = await t.ev(`
          const b = q('.dc-side-btn'), h = q('h1');
          return b && h && rendered(b) ? rect(h).t - rect(b.closest('.dc-side')).b : null;`);
        if (gap !== null && !near(gap, want))
          out.push(
            `the title is ${gap}px under the left menu button at ${w}px, not ${want}`,
          );
      }
      return out;
    },
  },
  {
    id: "side-scroll",
    text: "the left menu scrolls on its own, without moving the content or the page",
    async run(t) {
      await shortWindow(t);
      const a = await t.ev(`
        const s = side();
        const c = getComputedStyle(s);
        const r = rect(s);
        return { over: c.overflowY, long: s.scrollHeight > s.clientHeight + 1, x: r.l + r.w / 2, y: r.t + 30 };`);
      const out = [];
      if (!a.long)
        return ["the left menu does not overflow a window half its height"];
      if (!/^(auto|scroll)$/.test(a.over))
        out.push(`the left menu has overflow-y ${a.over}`);
      await t.mouse(a.x, a.y);
      await t.wheel(a.x, a.y, 160);
      await sleep(400);
      const b = await t.ev(
        `return { side: side().scrollTop, content: scroller().scrollTop, page: document.scrollingElement.scrollTop };`,
      );
      if (b.side < 1)
        out.push("the left menu does not scroll under the pointer");
      if (b.content > 0 || b.page > 0)
        out.push("scrolling the left menu moves the content or the page");
      return out;
    },
  },
  {
    id: "side-scrollbar",
    text: "the left menu's scroll bar shows only while the pointer is over it",
    async run(t) {
      await shortWindow(t);
      const a = await t.ev(`
        const r = rect(side());
        return { color: getComputedStyle(side()).scrollbarColor, x: r.l + r.w / 2, y: r.t + 30 };`);
      const out = [];
      const parts = (c) =>
        c.match(/rgba?\([^)]*\)|color\([^)]*\)|transparent/g) || [];
      if (!parts(a.color).length || !parts(a.color).every(transparent))
        out.push(
          `the left menu's scroll bar shows without the pointer (${a.color})`,
        );
      await t.mouse(a.x, a.y);
      await sleep(400);
      const hover = await t.ev(
        `return getComputedStyle(side()).scrollbarColor;`,
      );
      if (parts(hover).length && parts(hover).every(transparent))
        out.push(
          `the left menu's scroll bar does not show under the pointer (${hover})`,
        );
      return out;
    },
  },
  {
    id: "side-fade",
    text: "the left menu fades at the end it can still scroll to, and nowhere else",
    async run(t) {
      await shortWindow(t);
      const read = () =>
        t.ev(`
          const f = (p) => { const c = getComputedStyle(side(), p); return c.content !== 'none' && c.display !== 'none' && /gradient/.test(c.backgroundImage) ? parseFloat(c.opacity) : 0; };
          return { up: f('::before'), down: f('::after') };`);
      const go = async (at) => {
        const to = {
          start: "0",
          mid: "(s.scrollHeight - s.clientHeight) / 2",
          end: "s.scrollHeight",
        }[at];
        await t.ev(
          `const s = side(); s.scrollTop = ${to}; s.dispatchEvent(new Event('scroll'));`,
        );
        await sleep(350);
        return read();
      };
      const out = [];
      const start = await go("start");
      if (start.down < 0.9)
        out.push("no fade under the left menu while it can scroll down");
      if (start.up > 0.1)
        out.push("a fade above the left menu while it is at its top");
      const mid = await go("mid");
      if (mid.down < 0.9 || mid.up < 0.9)
        out.push("the left menu does not fade at both ends in the middle");
      const end = await go("end");
      if (end.down > 0.1)
        out.push("a fade under the left menu while it is at its end");
      if (end.up < 0.9)
        out.push("no fade above the left menu while it can scroll up");
      return out;
    },
  },
  {
    id: "side-heading",
    text: "the left menu's section names are 13/20 600 in the text color",
    async run(t) {
      await t.view(1280);
      const r = await t.ev(`
        const want = token('--text');
        return { want, hs: qa('.dc-side-h').map((h) => { const c = getComputedStyle(h); return { t: h.textContent.trim(), size: c.fontSize, lh: c.lineHeight, w: c.fontWeight, color: c.color }; }) };`);
      if (!r.hs.length)
        return ["the left menu has no section names (.dc-side-h)"];
      const out = [];
      for (const h of r.hs) {
        const got = `${h.size}/${h.lh} ${h.w}`;
        if (got !== "13px/20px 600")
          out.push(`"${h.t}" is ${got}, not 13px/20px 600`);
        if (h.color !== r.want)
          out.push(`"${h.t}" is ${h.color}, not the text color ${r.want}`);
      }
      return out;
    },
  },
  {
    id: "side-gap",
    text: "24px between the left menu's sections",
    async run(t) {
      await t.view(1280);
      const { n, gaps } = await t.ev(`
        const g = qa('.dc-grp').map(rect);
        return { n: g.length, gaps: g.slice(1).map((b, i) => b.t - g[i].b) };`);
      if (!n) return ["the left menu has no sections (.dc-grp)"];
      return gaps
        .filter((g) => !near(g, 24))
        .map((g) => `${g}px between two sections of the left menu, not 24`);
    },
  },
  {
    id: "heading-code",
    text: "code inside a heading looks like its heading: same font, no chip",
    async run(t) {
      const out = [];
      for (const w of [1280, 375]) {
        await t.view(w);
        const bad = await t.ev(`
          return qa('h1 code, h2 code, h3 code, h4 code').flatMap((code) => {
            const h = code.closest('h1, h2, h3, h4');
            const a = getComputedStyle(code), b = getComputedStyle(h);
            const off = ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing'].filter((k) => a[k] !== b[k]).map((k) => k + ' ' + a[k] + ', not ' + b[k]);
            if (a.backgroundColor !== 'rgba(0, 0, 0, 0)') off.push('background ' + a.backgroundColor);
            return off.length ? [h.tagName.toLowerCase() + ' "' + h.textContent.trim() + '": ' + off.join('; ')] : [];
          });`);
        for (const b of bad) out.push(`${b} (at ${w}px)`);
      }
      return out;
    },
  },
  {
    id: "diagram",
    text: "every diagram (`figure.dc-mermaid`) is Mermaid drawn on the page, and no picture stands in for one",
    async run(t) {
      const r = await t.ev(`
        return {
          images: qa('main figure.dc-mermaid img').map((i) => (i.getAttribute('src') || '').slice(0, 40)),
          figures: qa('main figure.dc-mermaid').map((f) => ({ drawn: !!f.querySelector('.mermaid svg .node'), error: !!f.querySelector('.error-icon, .error-text') })),
        };`);
      const out = r.images.map(
        (s) => `a diagram holds an image (${s}), a diagram is Mermaid`,
      );
      r.figures.forEach((f, i) => {
        if (!f.drawn || f.error)
          out.push(`diagram ${i + 1} is not drawn Mermaid`);
      });
      return out;
    },
  },
  {
    id: "diagram-tokens",
    text: "a diagram uses the token colors and font",
    async run(t) {
      const r = await t.ev(`
        const want = { fill: token('--bg'), stroke: token('--line-2'), edge: token('--text-3'), font: probe('font-family:var(--font-text)').font };
        const got = qa('.mermaid svg').map((svg) => {
          const shape = q('.node rect, .node polygon, .node path, .node circle', svg);
          const edge = q('.flowchart-link, .edgePath path', svg);
          const label = q('.nodeLabel, .label, text', svg);
          return {
            fill: shape && getComputedStyle(shape).fill, stroke: shape && getComputedStyle(shape).stroke,
            edge: edge && getComputedStyle(edge).stroke, font: label && getComputedStyle(label).fontFamily,
          };
        });
        return { want, got };`);
      const out = [];
      r.got.forEach((g, i) => {
        for (const [k, name] of [
          ["fill", "node fill"],
          ["stroke", "node line"],
          ["edge", "arrow line"],
          ["font", "font"],
        ])
          if (g[k] !== r.want[k])
            out.push(
              `diagram ${i + 1}: ${name} is ${g[k]}, the token is ${r.want[k]}`,
            );
      });
      return out;
    },
  },
  {
    id: "no-third-party",
    text: "no request, stylesheet, script or image goes to another site, except the page view analytics (a link to read is not one)",
    async run(t) {
      const own = REMOTE ? new URL(ROOT).host : "";
      const foreign = (u) =>
        /^https?:/.test(u) && new URL(u).host !== own && !analytics(u);
      const out = t.requests
        .filter((r) => foreign(r.url))
        .map((r) => `a ${r.type} request to ${r.url}`);
      const els = await t.ev(
        `// a canonical or alternate link names an address, it loads nothing: only the links that fetch a file count
        return qa('link[rel~="stylesheet"], link[rel~="icon"], link[rel~="preload"], link[rel~="modulepreload"], script[src], img[src], source[src], iframe[src], video[src]').map((e) => e.href || e.src || '').filter(Boolean);`,
      );
      for (const u of els)
        if (foreign(u) && !out.some((o) => o.endsWith(u)))
          out.push(`the page points at ${u}`);
      return out;
    },
  },
  {
    id: "local-assets",
    text: "Mermaid and the fonts come from the docs' own assets/",
    async run(t) {
      const out = [];
      const types = new Set(["Script", "Font"]);
      let scripts = 0;
      for (const r of t.requests) {
        if (!types.has(r.type) || !/^(https?|file):/.test(r.url)) continue;
        if (analytics(r.url)) continue;
        if (r.type === "Script") scripts += 1;
        if (!new URL(r.url).pathname.includes("/assets/"))
          out.push(`a ${r.type} from ${r.url}, not from assets/`);
      }
      if (!t.requests.some((r) => r.type === "Font"))
        out.push("no font was loaded from assets/");
      if (!scripts) out.push("no script was loaded from assets/");
      return out;
    },
  },
  {
    id: "edition",
    text: "Enterprise Docs has data-edition=enterprise, Docs does not",
    async run(t) {
      const ed = await t.ev(
        `return document.documentElement.dataset.edition || '';`,
      );
      if (t.kind !== "Docs" && t.kind !== "Enterprise Docs")
        return [`no navbar link is the current page (found "${t.kind}")`];
      if (t.enterprise && ed !== "enterprise")
        return [`the page is Enterprise Docs but data-edition is "${ed}"`];
      if (!t.enterprise && ed === "enterprise")
        return ["the page is Docs but data-edition is enterprise"];
      return [];
    },
  },
  {
    id: "enterprise-radius",
    text: "Enterprise Docs: 4px corners",
    enterprise: true,
    async run(t) {
      await t.view(1280);
      await t.reset();
      await t.ctrlK();
      const bad = await t.ev(`
        // a corner shows only where the element paints a border or a background
        const paints = (c) => ['Top', 'Right', 'Bottom', 'Left'].some((s) => parseFloat(c['border' + s + 'Width']) > 0 && c['border' + s + 'Style'] !== 'none') || !/rgba\\([^)]*,\\s*0\\)$|transparent/.test(c.backgroundColor) || c.backgroundImage !== 'none';
        return qa('body *').filter(rendered).flatMap((e) => {
          const c = getComputedStyle(e);
          if (!paints(c)) return [];
          const r = [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomRightRadius, c.borderBottomLeftRadius];
          return r.every((v) => v === '0px' || v === '4px') ? [] : [e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : '') + ' ' + r[0]];
        });`);
      return [...new Set(bad)].map((e) => `${e}: corners are not 4px`);
    },
  },
  {
    id: "enterprise-shadow",
    text: "Enterprise Docs: no shadow, also on the opened search menu, light and dark",
    enterprise: true,
    async run(t) {
      await t.view(1280);
      const out = [];
      for (const theme of ["light", "dark"]) {
        await t.reset();
        await t.ev(`document.documentElement.dataset.theme = '${theme}';`);
        await t.ctrlK();
        const bad = await t.ev(`
          return qa('body *').filter(rendered).filter((e) => getComputedStyle(e).boxShadow !== 'none').map((e) => e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : ''));`);
        for (const e of new Set(bad)) out.push(`${e} has a shadow (${theme})`);
      }
      return out;
    },
  },
  {
    id: "enterprise-layer-line",
    text: "Enterprise Docs: an opened layer has a 20% line, light and dark",
    enterprise: true,
    async run(t) {
      await t.view(1280);
      const out = [];
      for (const theme of ["light", "dark"]) {
        await t.reset();
        await t.ev(`document.documentElement.dataset.theme = '${theme}';`);
        await t.ctrlK();
        const r = await t.ev(`
          const c = q('#cmdk');
          const want = probe('border:1px solid color-mix(in srgb, var(--text) 20%, transparent)').border;
          const open = !!c && !c.hidden && c.getClientRects().length > 0;
          return { open, want, got: open ? getComputedStyle(c).borderTopColor : '', width: open ? getComputedStyle(c).borderTopWidth : '' };`);
        if (!r.open) out.push(`the search menu did not open (${theme})`);
        else if (r.got !== r.want || r.width !== "1px")
          out.push(
            `the opened layer has a ${r.width} ${r.got} line, not 1px ${r.want} (${theme})`,
          );
      }
      return out;
    },
  },
];

if (process.argv.includes("--list")) {
  for (const r of RULES) console.log(`${r.id}\t${r.text}`);
  process.exit(0);
}

/** A page that only sends the visitor elsewhere (`<meta http-equiv="refresh">`) is not a docs page: it has no navbar. */
const isRedirect = (file) =>
  /<meta[^>]+http-equiv="refresh"/i.test(fs.readFileSync(file, "utf8"));

/** The docs pages: every .html under a folder (not assets/, fonts/), or the paths given for a running server. */
function pageList() {
  if (REMOTE) return extraArgs;
  if (!fs.existsSync(ROOT)) return [];
  const only = flag("only");
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (/^(\.|node_modules$|assets$|fonts$)/.test(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html") && !isRedirect(p))
        out.push(path.relative(ROOT, p));
    }
  };
  walk(ROOT);
  return out.filter((p) => p.startsWith(only)).sort();
}

const list = pageList();
const problems = [];
if (list.length) {
  const cdp = await launch({ tag: "docs" });
  try {
    for (const p of list) {
      const t = await open(cdp, pageUrl(p));
      for (const rule of RULES) {
        if (rule.enterprise && !t.enterprise) continue;
        let found;
        try {
          found = await rule.run(t);
        } catch (e) {
          found = [`the rule could not be measured: ${e.message}`];
        }
        for (const line of found) problems.push(`[${rule.id}] ${p}: ${line}`);
      }
    }
  } finally {
    await cdp.close();
  }
}
finish("check-docs", list.length, problems);
