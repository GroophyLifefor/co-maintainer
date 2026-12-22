// Dead control audit for rebranding-mocks: on every page (and every tab of the repository page), click every
// button, menu item, summary and "#" link, one per fresh page load, and list the ones after which nothing changed:
// no navigation, no new tab, no dialog, no toast, no scroll, no change in the page.
// v2 (17 Dec): v1 opened the account menu before every click and compared the page by its length, so any click
// counted as alive when it closed the menu, and a swap of equal length (one row opened, the menu closed) counted
// as dead. Now the menu is opened only for its own items, the page is compared by its real changes (a mutation
// observer, net of attributes set back to the same value), and changes the page makes on its own (animations,
// a running log) are learned first and ignored. Left out: what is hidden (visibility too, like a closed side sheet)
// and the filter, tab or page already chosen. The clipboard is allowed, as a person's real click allows it.
// Pages run in 4 Chromes at once.
import fs from "node:fs";
import {
  ROOT,
  REMOTE,
  pageUrl,
  allPageList,
  finish,
  launch,
  sleep,
} from "./chrome-cdp.mjs";

// every page under ROOT, recursively, the repository page's tabs and two query pages, any extra URLs given as arguments
const extra = ["pulls", "findings", "knowledge", "remote", "pushes", "settings"]
  .map((t) => `demo/ent-repo.html#${t}`)
  .concat([
    "demo/ent-policy-edit.html?p=Strict",
    "demo/ent-repo.html?r=kyc-service",
  ])
  .filter((u) => !REMOTE && fs.existsSync(`${ROOT}/${u.split(/[?#]/)[0]}`));
const pages = [...allPageList(), ...extra];
const SEL =
  'button, [role="menuitem"], [role="tab"], a[href^="#"], a[href=""], a:not([href]), summary, [onclick], [data-say], [data-confirm]';

// foss/, demo/ and /demo/ are not published: a link to them is red, however it is written (`foss/index.html`,
// `../demo/x.html`, `/demo/`, `https://co-maintainer.com/demo/`)
const UNPUBLISHED =
  /^(?:(?:https?:)?\/\/(?:www\.)?co-maintainer\.com)?\/?(?:(?:\.\.?\/)+)?(?:foss|demo)(?:[/?#]|$)/i;
const LINKS = `[...document.querySelectorAll('[href],[src],[action]')].map((el) => el.getAttribute('href') ?? el.getAttribute('src') ?? el.getAttribute('action'))`;

// the observer: records what changes after it starts, the noise list holds paths of elements that change by themselves
const PATH = `(el) => { const p = []; for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) { let i = 1; for (let s = n.previousElementSibling; s; s = s.previousElementSibling) i += 1; p.unshift(n.tagName + i); } return p.join('/'); }`;
const WATCH = `(() => { const path = ${PATH}; window.__muts = []; window.__start = [location.href, Math.round(scrollY), document.querySelectorAll('dialog[open]').length];
  window.__mo = new MutationObserver((list) => list.forEach((m) => window.__muts.push({ t: m.target.nodeType === 1 ? m.target : m.target.parentElement, type: m.type, attr: m.attributeName, old: m.oldValue, added: m.addedNodes.length, removed: m.removedNodes.length })));
  window.__mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  window.__opened = 0; window.open = () => { window.__opened += 1; return null; };
  // a "#" link that nothing handled would only jump to the top (or reload, for href=""): stopped here, so it counts as dead
  if (!window.__guard) { window.__guard = 1; window.addEventListener('click', (e) => { const a = e.target.closest?.('a[href="#"], a[href=""]'); if (a && !e.defaultPrevented) e.preventDefault(); }); }
  return true; })()`;
const DIFF = `((noise) => { const path = ${PATH}; window.__mo.disconnect();
  const isNoise = (el) => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (noise.includes(path(n))) return true; return false; };
  const first = new Map(); const out = [];
  for (const m of window.__muts) {
    if (!m.t || isNoise(m.t)) continue;
    if (m.type === 'attributes') { const k = m.t; if (!first.has(k)) first.set(k, new Map()); if (!first.get(k).has(m.attr)) first.get(k).set(m.attr, m.old); continue; }
    out.push(m.type + ' ' + path(m.t));
  }
  for (const [el, attrs] of first) for (const [a, old] of attrs) if (el.getAttribute(a) !== old) out.push('attr ' + a + ' ' + path(el));
  const s = window.__start;
  if (location.href !== s[0]) out.push('url');
  if (Math.round(scrollY) !== s[1]) out.push('scroll');
  if (document.querySelectorAll('dialog[open]').length !== s[2]) out.push('dialog');
  if (window.__opened) out.push('window.open');
  return out; })`;
const NOISE = `(() => { const path = ${PATH}; const set = new Set(); for (const m of window.__muts) { if (m.t) set.add(path(m.t)); } window.__mo.disconnect(); return [...set]; })()`;
const LIST = `(() => { const menu = document.getElementById('nb-menu'); const av = document.querySelector('.nb-av'); if (av && menu?.hidden) av.click(); const r = [...document.querySelectorAll(${JSON.stringify(SEL)})].map((el, i) => ({ i, menu: !!el.closest('#nb-menu'), text: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40), current: el.classList.contains('on') || ['aria-selected', 'aria-pressed'].some((a) => el.getAttribute(a) === 'true') || el.getAttribute('aria-current') === 'page', visible: !!(el.offsetParent || el.closest('dialog[open]')) && el.checkVisibility({ visibilityProperty: true }) && !el.disabled && !el.closest('[aria-disabled="true"]') && !(el.tagName === 'A' && el.getAttribute('href') && !el.getAttribute('href').startsWith('#') && el.getAttribute('href') !== '') })); return r; })()`;

async function worker(list, out) {
  // its own Chrome on a free port with its own folder, so several audits can run at once
  const { base, send, close, onMessage } = await launch({ tag: "dead" });
  let loaded = null;
  let answered = false;
  onMessage((m) => {
    // A running server is shared by every page and every Chrome: a click that wrote to it (Dismiss, Remove) would take
    // controls away from a page read later. A write is answered here and never reaches the server, so the page still
    // reacts to the click and the data stays as it was.
    if (m.method === "Fetch.requestPaused") {
      const { requestId, request } = m.params;
      if (/^(GET|HEAD)$/.test(request.method))
        send("Fetch.continueRequest", { requestId });
      else
        send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "content-type", value: "application/json" },
          ],
          body: Buffer.from("{}").toString("base64"),
        });
    }
    // the dashboard asks with window.prompt and window.confirm: a question is a reaction, and it is
    // cancelled, so a Remove or a Clear that asks never goes through (the next controls still need the page)
    if (m.method === "Page.javascriptDialogOpening") {
      answered = true;
      send("Page.handleJavaScriptDialog", { accept: false });
    }
    if (m.method === "Page.loadEventFired" && loaded) {
      loaded();
      loaded = null;
    }
  });
  const ev = async (expr) =>
    (
      await send("Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      })
    ).result?.result?.value;
  const tabs = async () =>
    (await (await fetch(`${base}/json`)).json()).filter(
      (t) => t.type === "page",
    ).length;
  await send("Page.enable");
  if (REMOTE) await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  // a person's click may use the clipboard (Copy buttons), the audit's scripted click may too
  await send("Browser.grantPermissions", {
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  // an Export button must not drop a file into ~/Downloads
  await send("Browser.setDownloadBehavior", { behavior: "deny" });
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // a fresh load each time (about:blank first, so a hash-only change still reloads), then the page's own scripts settle
  const nav = (u) =>
    Promise.race([
      new Promise((r) => {
        loaded = r;
        send("Page.navigate", { url: u });
      }),
      sleep(5000),
    ]);
  // a click may have stored a demo account or a theme: each test starts from none
  const load = async (url) => {
    await nav("about:blank");
    await nav(url);
    if (await ev("localStorage.length")) {
      await ev("localStorage.clear()");
      await nav("about:blank");
      await nav(url);
    }
    await sleep(250);
  };
  for (const p of list) {
    const url = pageUrl(p);
    await load(url);
    for (const href of new Set(await ev(LINKS)))
      if (UNPUBLISHED.test(href))
        out.push(`${p}: link to ${href}, foss/ and demo/ are not published`);
    // what changes by itself: watched for a while with no click (the landing's scenes loop every 11 s)
    await load(url);
    await ev(WATCH);
    await sleep(/index|ent-job/.test(p) ? 12500 : 1500);
    const noise = await ev(NOISE);
    await load(url);
    // the filter, tab or page already chosen is left out: clicking it again rightly changes nothing
    const items = ((await ev(LIST)) || []).filter(
      (x) => x.visible && !x.current,
    );
    for (const it of items) {
      await load(url);
      if (it.menu) {
        await ev(`document.querySelector('.nb-av')?.click()`);
        await sleep(50);
      }
      const before = await tabs();
      await ev(WATCH);
      const clicked = await ev(
        `(() => {
const all = [...document.querySelectorAll(${JSON.stringify(SEL)})]
const label = (n) => (n.getAttribute('aria-label') || n.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40)
// a save earlier in this run can add or remove controls: when the index no longer fits, find it by its text
const el = label(all[${it.i}] || document.body) === ${JSON.stringify(it.text)} ? all[${it.i}] : all.find((n) => label(n) === ${JSON.stringify(it.text)} && n.checkVisibility())
if (!el) return false
el.click()
return true
})()`,
      );
      if (!clicked) {
        out.push(`${p}: "${it.text}" (not found after reload)`);
        continue;
      }
      tested += 1;
      await sleep(400);

      let changes;
      try {
        changes = await ev(`${DIFF}(${JSON.stringify(noise)})`);
      } catch {
        changes = ["navigated"];
      }
      if (changes === undefined) changes = ["navigated"];
      if (answered) changes = ["native dialog"];
      answered = false;
      if ((await tabs()) > before) changes = ["new tab"];
      if (!changes.length) out.push(`${p}: "${it.text}"`);
      // close tabs a click opened
      for (const t of (await (await fetch(`${base}/json`)).json())
        .filter((t) => t.type === "page")
        .slice(1))
        await fetch(`${base}/json/close/${t.id}`);
    }
  }
  await close();
}
let tested = 0;
const N = 4;
const out = [];
const lists = Array.from({ length: N }, () => []);
pages.forEach((p, i) => lists[i % N].push(p));
await Promise.all(lists.map((l) => worker(l, out)));
out.sort();
console.log(`${tested} controls clicked on ${pages.length} pages`);
finish("check-dead", pages.length, out);
