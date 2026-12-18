// Icon and text alignment audit for rebranding-mocks: every visible icon (svg) that sits next to text in the same
// element must share the text's middle line (within 1.5px). Prints each pair that does not, per page.
import { pageUrl, allPageList, finish, launch, sleep } from "./chrome-cdp.mjs";

const pages = allPageList(); // every page under the root, plus extra paths
const { send, close } = await launch({ tag: "icons" });
const AUDIT = `(() => {
  const out = [];
  for (const svg of document.querySelectorAll('svg')) {
    const r = svg.getBoundingClientRect();
    if (r.width < 8 || r.width > 40 || r.height < 8 || r.height > 40 || svg.closest('[hidden], dialog:not([open]), .db, .scene, .view, .hs-term, .code') ) continue;
    const parent = svg.parentElement;
    // the text right after the icon in the same element
    let node = svg.nextSibling, rect = null;
    while (node && !rect) {
      if (node.nodeType === 1 && (getComputedStyle(node).position === 'absolute' || getComputedStyle(node).opacity === '0')) { node = node.nextSibling; continue; } // tooltips and hidden notes are not the icon's text
      if (node.nodeType === 3 && node.textContent.trim()) { const range = document.createRange(); range.selectNodeContents(node); const rs = range.getClientRects(); if (rs.length) rect = rs[0]; }
      else if (node.nodeType === 1 && node.textContent.trim() && !node.matches('svg')) { const rs = node.getClientRects(); if (rs.length) rect = node.firstChild && node.firstChild.nodeType === 3 ? (() => { const range = document.createRange(); range.selectNodeContents(node.firstChild); return range.getClientRects()[0]; })() : rs[0]; }
      node = node.nextSibling;
    }
    if (!rect || rect.height === 0) continue;
    const iconMid = r.top + r.height / 2, textMid = rect.top + rect.height / 2;
    const off = Math.round((iconMid - textMid) * 10) / 10;
    if (Math.abs(off) > 1.5) out.push((parent.className || parent.tagName).toString().slice(0, 30) + ' "' + (parent.textContent.trim().slice(0, 24)) + '": icon ' + (off > 0 ? 'lower' : 'higher') + ' by ' + Math.abs(off) + 'px');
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
finish("check-icons", pages.length, problems);
