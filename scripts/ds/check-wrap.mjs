// Wrap audit for rebranding-mocks: text that must stay on one line (URLs and IDs in mono, buttons, badges, tabs,
// chips, table headers, field labels, stat labels and numbers, menu items) must not break onto a second line.
// Prints each element that wraps, per page and width. Paragraphs and descriptions may wrap, they are not checked.
import { pageUrl, allPageList, finish, launch, sleep } from "./chrome-cdp.mjs";

const pages = allPageList(); // every page under the root, plus extra paths
const { send, close } = await launch({ tag: "wrap" });
const SEL =
  ".mono, code, kbd, button, .btn, .bdg, .st-tab, .chip, th, .st-l > b, .stat .lb, .stat .n, .lb, .n, .side .item, .nav a, .menu a, .tab, .qseg a, .db-side a, .who-opt b, .pick b, h1, h2, .brand, .blk, .org-chip";
const AUDIT = `(() => {
  const out = [];
  for (const el of document.querySelectorAll(${JSON.stringify(SEL)})) {
    if (el.closest('[hidden], dialog:not([open]), .scene, .view, .hs-term, .code, pre, textarea, .guide-md, .snippet, .copy-val') || !el.offsetParent) continue;
    // display headings are set on several lines on purpose, page titles may wrap on a phone
    if (el.matches('.hx h1, .cta h2') || (el.matches('h1, h2, .link-btn') && innerWidth < 768)) continue;
    const text = el.textContent.trim();
    if (!text || text.length > 80) continue;
    // an element built of blocks (a title over a description) is meant to be several lines
    if ([...el.querySelectorAll('*')].some((c) => !c.closest('svg') && /^(block|grid|flex|list-item|table)/.test(getComputedStyle(c).display) && c.textContent.trim())) continue;
    // lines = text lines only, told apart by more than half the font size
    const size = parseFloat(getComputedStyle(el).fontSize) || 14;
    const tops = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) { const n = walk.currentNode; if (!n.textContent.trim() || n.parentElement.closest('svg')) continue; const r = document.createRange(); r.selectNodeContents(n); for (const rect of r.getClientRects()) if (rect.width > 1) tops.push(rect.top); }
    tops.sort((a, b) => a - b);
    let lines = tops.length ? 1 : 0;
    for (let i = 1; i < tops.length; i += 1) if (tops[i] - tops[i - 1] > size * 0.6) lines += 1;
    if (lines > 1) out.push((el.className && typeof el.className === 'string' ? el.className.split(' ')[0] : el.tagName.toLowerCase()) + ' "' + text.slice(0, 40) + '" wraps onto ' + lines + ' lines');
  }
  return [...new Set(out)];
})()`;
const problems = [];
for (const [width] of [[1280], [375]]) {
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
      expression: AUDIT,
      returnByValue: true,
    });
    for (const line of result.result.value || [])
      problems.push(`${p} at ${width}px: ${line}`);
  }
}
await close();
finish("check-wrap", pages.length, problems);
