// Spacing audit for rebranding-mocks, in a headless Chrome. The design system's Layout page: blocks in the
// content are 24px apart, 16px below 768px. A "block" is a box you can see: a background, a border or a ring
// that differs from its parent. For every visible block, its next visible sibling block must start at least
// that far below (or beside) it. Prints every pair that is closer, per page and width.
// Also: a button group must stay on one line (see "button group torn apart" below).
import { pageUrl, allPageList, finish, launch, sleep } from "./chrome-cdp.mjs";

const pages = allPageList(); // every page under the root, plus extra paths with a hash, e.g. demo/ent-repo.html#settings
const { send, close } = await launch({ tag: "space" });

const AUDIT = (min) => `(() => {
  const MIN = ${min};
  const seen = (el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 24 || cs.visibility === 'hidden' || el.offsetParent === null && cs.position !== 'fixed') return false;
    const bg = cs.backgroundColor, parentBg = el.parentElement ? getComputedStyle(el.parentElement).backgroundColor : '';
    const filled = bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && bg !== parentBg;
    const bordered = ['Top','Right','Bottom','Left'].some((s) => parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none') && cs.borderTopWidth !== '0px' && cs.borderBottomWidth !== '0px';
    const ringed = /0px 0px 0px [1-9]/.test(cs.boxShadow);
    return filled || bordered || ringed; };
  const name = (el) => (el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '')).slice(0, 40);
  const out = [];
  const scope = document.querySelector('main') || document.body;
  for (const el of scope.querySelectorAll('*')) {
    if (el.closest('table, svg, nav, header, .db, dialog, [hidden], .pm, .wn, .pal, .scene, .view, .hs-term, .code, .fx-code')) continue;
    if (el.parentElement && getComputedStyle(el.parentElement).gap === '1px') continue; // 1px gaps are drawn dividers
    if (!seen(el)) continue;
    let next = el.nextElementSibling;
    while (next && (next.hidden || getComputedStyle(next).display === 'none' || next.tagName === 'SCRIPT')) next = next.nextElementSibling;
    if (!next || !seen(next)) continue;
    const a = el.getBoundingClientRect(), b = next.getBoundingClientRect();
    const vertical = b.top >= a.bottom - 1; const horizontal = b.left >= a.right - 1;
    const gap = vertical ? b.top - a.bottom : horizontal ? b.left - a.right : -1;
    // what the gap must be: controls 8px apart, stat cards 12px (Stats), any other block MIN (Layout)
    const control = (x) => x.matches('button, a.btn, .btn, input, select, textarea, label.qbox, label.dr, .qseg, .bdg, .toggle, .solid, .line, .cmd, kbd, select.period');
    const statCard = (x) => x.matches('.stat, .lic-c, .who-opt, .pick'); // cards of one group: 12px (Stats)
    // Spacing, "Denser in Enterprise": between cards 12px, 8px in Enterprise and in FOSS below 768px
    const cardGap = document.documentElement.getAttribute('data-edition') === 'enterprise' || innerWidth < 768 ? 8 : 12;
    const need = control(el) || control(next) ? 8 : statCard(el) && statCard(next) ? cardGap : MIN;
    if (gap >= 0 && gap < need) out.push(name(el) + ' → ' + name(next) + ': ' + Math.round(gap) + 'px (needs ' + need + ')');
    // controls side by side in one row must stay a group: more than 32px apart reads as scattered
    const split = getComputedStyle(el.parentElement).justifyContent === 'space-between' && [...el.parentElement.children].filter((c) => c.offsetParent).length === 2; // a toolbar of two groups, left and right, on purpose
    if (!split && horizontal && control(el) && control(next) && gap > 32 && Math.abs(a.top - b.top) < 8) out.push(name(el) + ' → ' + name(next) + ': ' + Math.round(gap) + 'px apart in one row (scattered)');
  }
  // Inside a card (a bordered box with corners): a box or a paragraph that does not run edge to edge sits the same
  // distance from every side it touches: the card's edges, the header line above it, a footer line below it.
  // Murat, 17 Dec: a preview box stuck to its card's header line (0px above, 16px on the other sides).
  const px = (v) => parseFloat(v) || 0;
  const isCtl = (x) => x.matches('button, a.btn, .btn, input, select, textarea, label.qbox, label.dr, .qseg, .bdg, .toggle, .solid, .line, .cmd, kbd, select.period');
  const card = (x) => { const cs = getComputedStyle(x); return px(cs.borderTopWidth) > 0 && px(cs.borderBottomWidth) > 0 && px(cs.borderTopLeftRadius) > 0 && x.getBoundingClientRect().width >= 200; };
  const shown = (x) => x && !x.hidden && getComputedStyle(x).display !== 'none' && x.tagName !== 'SCRIPT' && x.getBoundingClientRect().height > 0;
  const lineBelow = (x) => { const cs = getComputedStyle(x); return px(cs.borderBottomWidth) > 0 && cs.borderBottomStyle !== 'none'; };
  const lineAbove = (x) => { const cs = getComputedStyle(x); return px(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none'; };
  for (const c of scope.querySelectorAll('*')) {
    if (c.closest('table, svg, nav, header, .db, dialog, [hidden], .pm, .wn, .pal, .scene, .view, .hs-term, .code, .fx-code') || !card(c) || !c.offsetParent) continue;
    const cr = c.getBoundingClientRect(), ccs = getComputedStyle(c);
    const inner = { top: cr.top + px(ccs.borderTopWidth), bottom: cr.bottom - px(ccs.borderBottomWidth), left: cr.left + px(ccs.borderLeftWidth), right: cr.right - px(ccs.borderRightWidth) };
    const kids = [...c.children].filter(shown);
    kids.forEach((b, i) => {
      if (!(seen(b) || b.matches('p'))) return;
      if (card(b) || isCtl(b)) return; // a card inside a card is its own case; a lone control aligns, it is not a box
      const r = b.getBoundingClientRect();
      const left = r.left - inner.left, right = inner.right - r.right;
      if (left < 1 && right < 1) return; // edge to edge: rows, tables, dividers
      const sides = {};
      if (left <= 48) sides.left = left; // a side more than 48px away is not touched: the box is aligned to the other side
      if (right <= 48) sides.right = right;
      // cards side by side in a row are stretched to one height: the shorter one's free space below is not an inset
      const pcs = c.parentElement ? getComputedStyle(c.parentElement) : null;
      const row = !!pcs && ((/grid/.test(pcs.display) && pcs.gridTemplateColumns.split(' ').length > 1) || (/flex/.test(pcs.display) && pcs.flexDirection.startsWith('row'))) && [...c.parentElement.children].some((x) => x !== c && shown(x) && Math.abs(x.getBoundingClientRect().top - cr.top) < 2);
      const prev = kids[i - 1], next = kids[i + 1];
      if (!prev) sides.top = r.top - inner.top; else if (lineBelow(prev) && prev.getBoundingClientRect().width >= cr.width - 4) sides.top = r.top - prev.getBoundingClientRect().bottom;
      if (!next) { if (!row) sides.bottom = inner.bottom - r.bottom; } else if (lineAbove(next) && next.getBoundingClientRect().width >= cr.width - 4) sides.bottom = next.getBoundingClientRect().top - r.bottom;
      const v = Object.values(sides).map(Math.round);
      if (v.length > 1 && Math.max(...v) - Math.min(...v) > 1) out.push(name(b) + ' inside ' + name(c) + ': uneven inset ' + Object.entries(sides).map(([k, x]) => k + ' ' + Math.round(x)).join(', '));
    });
  }
  // A button group torn apart: buttons that are siblings in one container belong together (Replace/Remove,
  // Cancel/Save, the actions beside a field). If they land on different lines, the group is broken, and rows of the
  // same kind then look different. Flags a container whose visible direct-child buttons start on different lines.
  // Chosen for few false positives: only direct siblings (a button in a menu or a table cell of its own is not a group),
  // lines told apart by more than half a button's height, and the groups that may wrap by design are skipped:
  // filter/tab/segmented sets and anchor lists (role tablist, radiogroup, .qseg, .chips, .tabs, .filters, .pills, .st-tabs,
  // .jump), which are lists of choices, not one action, and a stack of buttons that each fill the container's width (a list
  // of rows on purpose, e.g. the account picker). A wrapped list of choices is a layout choice, a wrapped action pair is a fault.
  const BTN = 'button, a.btn, .btn';
  const CHOICES = '[role=tablist], [role=radiogroup], [role=toolbar], .qseg, .seg, .chips, .tabs, .filters, .pills, .st-tabs, .jump, .pm, .pal, .scene, .view, .hs-term';
  for (const parent of scope.querySelectorAll('*')) {
    if (parent.closest('svg, [hidden], .pm, .pal, .scene, .view, .hs-term') || parent.matches(CHOICES) || parent.closest(CHOICES)) continue;
    const btns = [...parent.children].filter((c) => c.matches(BTN) && c.getClientRects().length && c.getBoundingClientRect().width > 0 && getComputedStyle(c).visibility !== 'hidden');
    if (btns.length < 2) continue;
    const tops = btns.map((b) => b.getBoundingClientRect());
    const h = Math.min(...tops.map((r) => r.height));
    const pw = parent.getBoundingClientRect().width - px(getComputedStyle(parent).paddingLeft) - px(getComputedStyle(parent).paddingRight);
    if (tops.every((r) => r.width >= pw - 4)) continue; // a stack of full-width rows is a list, not a split group
    if (Math.max(...tops.map((r) => r.top)) - Math.min(...tops.map((r) => r.top)) > h / 2) out.push(name(parent) + ': buttons torn apart onto different lines (' + btns.map((b) => '"' + b.textContent.trim().slice(0, 20) + '" y' + Math.round(b.getBoundingClientRect().top)).join(', ') + ')');
  }
  return [...new Set(out)];
})()`;

const problems = [];
for (const [width, min] of [
  [1280, 24],
  [375, 16],
]) {
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: width < 768,
  });
  for (const p of pages) {
    await send("Page.navigate", { url: pageUrl(p) });
    await sleep(700);
    const { result } = await send("Runtime.evaluate", {
      expression: AUDIT(min),
      returnByValue: true,
    });
    for (const line of result.result.value || [])
      problems.push(`${p} at ${width}px: ${line}`);
  }
}
await close();
finish("check-spacing", pages.length, problems);
