// Cut off content: a box with overflow hidden or clip that is narrower than its content. Nothing shows that there is
// more and nothing reaches it. check-mocks.mjs runs this at 768, 1280 and 1440 px (375 px has its own stricter rule 4,
// which also looks at boxes that scroll). Unlike rule 4, tables are not left out: a table box that hides a column is
// what this rule is for.

/** An overflow that is meant, by name, each with its reason. Nothing else is allowed. */
export const ALLOWED = [];

// Not looked at, because there is nothing to read there: a field's own value (it scrolls with the caret), drawings,
// hidden parts and boxes for screen readers (under 2px). A cut with an ellipsis or a fade is reported too: if it is
// meant, it gets its own line above.
export const CUT = `(() => {
  const allowed = ${JSON.stringify(ALLOWED.map((a) => a.selector))};
  const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    if (el.matches('input,textarea,select') || el.closest('svg,[hidden],[aria-hidden=true],dialog:not([open])') || !el.getClientRects().length) continue;
    if (allowed.some((s) => el.matches(s))) continue;
    const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden') continue;
    if (!/hidden|clip/.test(cs.overflowX)) continue;
    const px = el.scrollWidth - el.clientWidth;
    if (px <= 1) continue;
    const above = headings.filter((h) => h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
    const name = el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).join('.') : '');
    out.push('under "' + (above ? above.textContent.trim().replace(/\\s+/g, ' ') : 'no heading') + '": ' + px + 'px cut off in ' + name.slice(0, 40));
  }
  return [...new Set(out)];
})()`;
