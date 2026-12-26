// Layout audit: five shapes no computed style shows, each a bug the dashboard has had. Every page runs at 1280 and
// 375 px, light and dark. A problem line is `[rule] page at <width>px <theme>: selector: what`.
//
//   node scripts/ds/check-layout.mjs [--root=<folder or address>] [paths ...]
//
//   card-edge       a button, field or text inside a .card sits less than 8px from the card's inner border.
//   overlap         two labels, buttons or fields cover each other by more than 1px. Only within one layer: a fixed or
//                   sticky bar over the content that scrolls under it is meant to be there and is not compared.
//   select-value    the selected value of a select or combobox cannot be read: cut, no width, or its background's color.
//   bar-baseline    the bars of one chart (rects of an svg, bars of .chart or .bars) do not end on one line (1px).
//   wrap-fragments  a sentence with links or code, in a box wider than 200px, has a line of one word or of fewer
//                   than 12 characters, the last line included. One word of 12 or more that is too long to share a
//                   line with the word before or after it is not one: a long code name has nowhere else to go.
import { pageUrl, allPageList, finish, launch, sleep } from "./chrome-cdp.mjs";

/** Problems the dashboard already had when this audit arrived. `page` is the path as given to the audit, `rule` the
 *  rule, `selector` an element it may name (it, or anything inside it), `task` the task that fixes it, or "new".
 *  Take a line out when its task lands: a line that matches nothing is printed. */
export const ALLOWED = [
  {
    page: "/repos/acme/widgets/settings",
    rule: "select-value",
    selector: "#review-event",
    task: "new",
  },
  {
    page: "/settings",
    rule: "select-value",
    selector: "#def-review-event",
    task: "new",
  },
  {
    page: "/settings",
    rule: "select-value",
    selector: "#def-policy",
    task: "new",
  },
  {
    page: "/settings/defaults",
    rule: "select-value",
    selector: "#def-review-event",
    task: "new",
  },
  {
    page: "/settings/defaults",
    rule: "select-value",
    selector: "#def-policy",
    task: "new",
  },
  {
    page: "/login",
    rule: "wrap-fragments",
    selector: "div.card > p.hint",
    task: "new",
  },
  // The webhook notice: its URL holds the server's port, so whether a line comes out short changes between runs.
  {
    page: "/repos/acme/widgets",
    rule: "wrap-fragments",
    selector: "div.txt > p",
    task: "new",
  },
  {
    page: "/repos/acme/widgets/settings",
    rule: "wrap-fragments",
    selector: "label.choice > span",
    task: "new",
  },
  {
    page: "/repos/new",
    rule: "wrap-fragments",
    selector: "div.field > p.hint",
    task: "new",
  },
  {
    page: "/settings",
    rule: "wrap-fragments",
    selector: "div.card-body > p",
    task: "new",
  },
  {
    page: "/settings",
    rule: "wrap-fragments",
    selector: "div.fields > p.hint",
    task: "new",
  },
  {
    page: "/settings/server",
    rule: "wrap-fragments",
    selector: "div.card-body > p",
    task: "new",
  },
  {
    page: "/settings/sign-in",
    rule: "wrap-fragments",
    selector: "div.fields > p.hint",
    task: "new",
  },
  // A finding title with code in it leaves a short line.
  ...[
    "/findings",
    "/findings?state=all&severity=P1",
    "/repos/acme/widgets/findings",
    "/repos/acme/widgets/findings?state=all&pr=7&q=a",
  ].map((page) => ({
    page,
    rule: "wrap-fragments",
    selector: "span.t > a",
    task: "new",
  })),
  {
    page: "/repos/acme/widgets/pulls/7",
    rule: "wrap-fragments",
    selector: "div.finding-head > b",
    task: "new",
  },
];

const AUDIT = `(() => {
  const found = [];
  const name = (el) => {
    const one = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + [...e.classList].slice(0, 3).map((c) => '.' + c).join('');
    return el.parentElement && el.parentElement !== document.body ? one(el.parentElement) + ' > ' + one(el) : one(el);
  };
  const add = (rule, el, what) => found.push({ rule, el, selector: name(el), what });
  const shown = (el) => {
    if (!el.getClientRects().length || el.closest('[hidden],dialog:not([open]),details:not([open]) > :not(summary)')) return false;
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.visibility === 'hidden' || cs.opacity === '0') return false;
      // boxes for screen readers only
      if (cs.position === 'absolute' && (e.offsetWidth <= 1 || e.offsetHeight <= 1 || cs.clip === 'rect(0px, 0px, 0px, 0px)')) return false;
    }
    return true;
  };
  // The part of a rect that can be seen: what a scrolling or clipping box between the element and \`stop\` leaves.
  const clipped = (rect, el, stop) => {
    let { left, right, top, bottom } = rect;
    for (let e = el; e && e !== stop && e !== document.body; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const r = e.getBoundingClientRect();
      left = Math.max(left, r.left); right = Math.min(right, r.right); top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom);
    }
    return right - left > 1 && bottom - top > 1 ? { left, right, top, bottom } : null;
  };
  const textRects = (node) => {
    const range = document.createRange(); range.selectNodeContents(node);
    return [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
  };

  // card-edge
  for (const card of document.querySelectorAll('.card')) {
    if (!shown(card)) continue;
    const c = card.getBoundingClientRect(); const cs = getComputedStyle(card);
    const inner = { left: c.left + parseFloat(cs.borderLeftWidth), right: c.right - parseFloat(cs.borderRightWidth), top: c.top + parseFloat(cs.borderTopWidth), bottom: c.bottom - parseFloat(cs.borderBottomWidth) };
    const check = (el, rect, what) => {
      const r = clipped(rect, el, card);
      if (!r) return;
      const gaps = { left: r.left - inner.left, right: inner.right - r.right, top: r.top - inner.top, bottom: inner.bottom - r.bottom };
      // Content of a box that scrolls passes under its edges: those sides are not judged.
      for (let e = el; e && e !== card; e = e.parentElement) {
        const o = getComputedStyle(e);
        if (/auto|scroll/.test(o.overflowY) && e.scrollHeight > e.clientHeight + 1) { delete gaps.top; delete gaps.bottom; }
        if (/auto|scroll/.test(o.overflowX) && e.scrollWidth > e.clientWidth + 1) { delete gaps.left; delete gaps.right; }
      }
      const near = Object.entries(gaps).filter(([, gap]) => gap < 7.5);
      if (near.length) add('card-edge', el, what + ' ' + near.map(([side, gap]) => Math.round(gap) + 'px from the ' + side).join(', '));
    };
    for (const el of card.querySelectorAll('button,input:not([type=hidden]),select,textarea,.btn'))
      if (el.closest('.card') === card && shown(el)) check(el, el.getBoundingClientRect(), 'control');
    const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode; const el = node.parentElement;
      if (!node.textContent.trim() || el.closest('.card') !== card || el.closest('button,select,textarea,option,svg,.btn') || !shown(el)) continue;
      for (const rect of textRects(node)) check(el, rect, 'text "' + node.textContent.trim().slice(0, 30) + '"');
    }
  }

  // overlap
  const layer = (el) => { for (let e = el; e; e = e.parentElement) if (/fixed|sticky/.test(getComputedStyle(e).position)) return e; return null; };
  const boxes = [...document.querySelectorAll('label,button,.btn,input:not([type=hidden]),select,textarea')]
    .filter(shown)
    .map((el) => ({ el, layer: layer(el), r: clipped(el.getBoundingClientRect(), el, null) }))
    .filter((b) => b.r);
  for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
    const a = boxes[i], b = boxes[j];
    if (a.layer !== b.layer || a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
    const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (w > 1 && h > 1) add('overlap', a.el, 'covers ' + name(b.el) + ' by ' + Math.round(w) + 'x' + Math.round(h) + 'px');
  }

  // select-value
  const paint = document.createElement('canvas').getContext('2d');
  const rgba = (color) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = '#000'; paint.fillStyle = color; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data]; };
  const background = (el) => {
    for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3] > 250) return c; }
    return [255, 255, 255, 255];
  };
  for (const el of document.querySelectorAll('select,[role=combobox]')) {
    if (!shown(el)) continue;
    const select = el.tagName === 'SELECT';
    const value = (select ? [...el.selectedOptions].map((o) => o.text).join(', ') : el.tagName === 'INPUT' ? el.value : el.textContent).trim();
    if (!value || el.multiple) continue;
    const cs = getComputedStyle(el); const box = el.getBoundingClientRect();
    paint.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    // the browser's own arrow takes about 18px of the content box
    const arrow = select && cs.appearance !== 'none' ? 18 : 0;
    const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - arrow;
    const need = paint.measureText(value).width;
    const text = rgba(cs.color), back = background(el);
    const label = 'value "' + value.slice(0, 30) + '"';
    if (room <= 0 || box.width < 1) add('select-value', el, label + ' has no width');
    else if (need > room + 1) add('select-value', el, label + ' is cut: ' + Math.round(need) + 'px of text in ' + Math.round(room) + 'px');
    else if (box.height < parseFloat(cs.fontSize)) add('select-value', el, label + ' is cut: ' + Math.round(box.height) + 'px high');
    else if (text[3] < 10 || text.slice(0, 3).every((v, i) => Math.abs(v - back[i]) < 8)) add('select-value', el, label + ' has the color of its background');
  }

  // bar-baseline
  for (const chart of document.querySelectorAll('svg,.chart,.bars')) {
    // A drawn flowchart is boxes and arrows, its boxes have no common baseline.
    if (!shown(chart) || chart.parentElement.closest('svg,.flowchart')) continue;
    const whole = chart.getBoundingClientRect();
    const svg = chart.tagName.toLowerCase() === 'svg';
    let bars = (svg
      ? [...chart.querySelectorAll('rect')].filter((r) => { const b = r.getBoundingClientRect(); return b.width < whole.width * 0.9; })
      : [...chart.querySelectorAll('*')].filter((e) => !e.children.length && !e.textContent.trim() && !e.closest('svg'))
    ).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
    // In an svg, rects above one another are one column (a stacked bar, a diagram): its bottom is the lowest of them.
    if (svg) bars = bars.sort((a, b) => a.left - b.left).reduce((columns, r) => {
      const last = columns[columns.length - 1];
      if (last && r.left < last.right - 1) { last.right = Math.max(last.right, r.right); last.bottom = Math.max(last.bottom, r.bottom); }
      else columns.push({ left: r.left, right: r.right, bottom: r.bottom });
      return columns;
    }, []);
    // icons are drawn with rects too: a chart is at least three bars side by side
    if (bars.length < 3 || whole.width < 64) continue;
    const low = Math.max(...bars.map((r) => r.bottom));
    const off = bars.filter((r) => low - r.bottom > 1);
    if (off.length) add('bar-baseline', chart, off.length + ' of ' + bars.length + ' bars end up to ' + Math.round(low - Math.min(...off.map((r) => r.bottom))) + 'px above the lowest');
  }

  // wrap-fragments
  const inline = (el) => getComputedStyle(el).display.startsWith('inline') || getComputedStyle(el).display === 'contents';
  const blocks = new Set();
  for (const el of document.querySelectorAll('a,code')) {
    let e = el.parentElement;
    while (e && inline(e)) e = e.parentElement;
    if (e) blocks.add(e);
  }
  for (const block of blocks) {
    if (!shown(block) || block.closest('pre,nav,svg,textarea') || block.clientWidth <= 200) continue;
    // A sentence: text of its own between the links and code. A list of links or a row of parts is not one.
    const own = [...block.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own.length) continue;
    const lines = [];
    const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode;
      if (!shown(node.parentElement)) continue;
      const range = document.createRange();
      for (const match of node.textContent.matchAll(/\\S+/g)) {
        range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
        const rects = [...range.getClientRects()].filter((r) => r.width >= 1);
        // a word broken over lines is as wide as its pieces together
        const word = { text: match[0], width: rects.reduce((sum, r) => sum + r.width, 0) };
        for (const r of rects) {
          const mid = (r.top + r.bottom) / 2;
          let line = lines.find((l) => Math.abs(l.mid - mid) < r.height / 2);
          if (!line) lines.push((line = { mid, words: [] }));
          line.words.push(word);
        }
      }
    }
    lines.sort((a, b) => a.mid - b.mid);
    if (lines.length < 2) continue;
    const text = (l) => l.words.map((w) => w.text).join(' ');
    const bs = getComputedStyle(block);
    const room = block.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight);
    const space = parseFloat(bs.fontSize) / 4;
    // too long to share a line with the word before or after it: its own line is the only place for it
    const unavoidable = (l, i) => l.words.length === 1 && text(l).length >= 12 &&
      [lines[i - 1]?.words.at(-1), lines[i + 1]?.words[0]].every((near) => !near || near === l.words[0] || l.words[0].width + space + near.width > room);
    const short = lines.filter((l, i) => (l.words.length === 1 || text(l).length < 12) && !unavoidable(l, i));
    if (short.length) add('wrap-fragments', block, lines.length + ' lines, with "' + text(short[0]).slice(0, 30) + '" alone on one');
  }

  const allowed = window.__allowed || [];
  const used = new Set();
  const left = found.filter((f) => {
    const hit = allowed.filter((a) => a.rule === f.rule && f.el.closest(a.selector));
    for (const a of hit) used.add(a.index);
    return !hit.length;
  });
  return { problems: [...new Set(left.map((f) => JSON.stringify([f.rule, f.selector, f.what])))].map((s) => JSON.parse(s)), used: [...used] };
})()`;

/** Runs in the page: the theme, no motion, and the allowed lines of this page. */
function prepare(theme, allowed) {
  const style = document.createElement("style");
  style.textContent =
    "*,*::before,*::after{transition:none!important\x3banimation:none!important}";
  document.head.appendChild(style);
  document.documentElement.setAttribute("data-theme", theme);
  window.__allowed = allowed;
}

const pages = allPageList();
const { send, close } = await launch({ tag: "layout" });
const evaluate = async (expression) => {
  const res = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  if (res.result?.exceptionDetails)
    throw new Error(
      res.result.exceptionDetails.exception?.description || "audit failed",
    );
  return res.result?.result?.value;
};
const problems = [];
const used = new Set();
try {
  for (const width of [1280, 375]) {
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: width < 768,
    });
    for (const p of pages) {
      await send("Page.navigate", { url: pageUrl(p) });
      await sleep(700);
      const allowed = ALLOWED.map((a, index) => ({ ...a, index })).filter(
        (a) => a.page === p,
      );
      for (const theme of ["light", "dark"]) {
        await evaluate(
          `(${prepare})(${JSON.stringify(theme)}, ${JSON.stringify(allowed)})`,
        );
        await sleep(50);
        const got = await evaluate(AUDIT);
        for (const i of got.used) used.add(i);
        for (const [rule, selector, what] of got.problems)
          problems.push(
            `[${rule}] ${p} at ${width}px ${theme}: ${selector}: ${what}`,
          );
      }
    }
  }
} finally {
  await close();
}
for (const [i, a] of ALLOWED.entries())
  if (!used.has(i) && pages.includes(a.page))
    console.log(
      `allowed but not seen: [${a.rule}] ${a.page}: ${a.selector} (${a.task})`,
    );
finish("check-layout", pages.length, problems);
