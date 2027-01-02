// Shared by the design system audits (scripts/ds/). What every audit needs, in one place:
// 1. target(): where the pages are. `--root=<folder or address>` (default `site-dist`, or SITE_ROOT):
//    a folder is read from disk (pages are found recursively, opened as file:// URLs, its CSS, HTML and JS are
//    scanned), an address (http://127.0.0.1:4400/) is a running server: the pages are the paths given as
//    arguments (`/`, `/repos`), and only what a browser sees is audited.
// 2. pages(): the page list of the target, plus the extra paths given on the command line.
// 3. launch(): a headless Chrome that is safe to run next to other audits: its own new user-data-dir in the
//    temp folder and a free port the OS picks (--remote-debugging-port=0, read back from DevToolsActivePort).
//    close() stops that Chrome and deletes its folder.
// 4. finish(): the end of every audit. It prints how many pages it looked at. Zero pages is red: an audit that
//    looked at nothing proves nothing. Any problem is red too. The exit code carries it to CI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** What the site still serves in its old design: pages, folders and files, as paths under the root, that the audits
 *  leave alone until the redesign replaces them. Take a path off this list when its page is redesigned. */
export const LEGACY = new Set(["why-should-i-choose-it.html", "vs", "blog"]);
const legacy = (root, file) => {
  const rel = path.relative(root, file).split(path.sep).join("/");
  return [...LEGACY].some((l) => rel === l || rel.startsWith(`${l}/`));
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const argv = process.argv.slice(2);
const rootArg =
  (argv.find((a) => a.startsWith("--root=")) || "").slice(7) ||
  process.env.SITE_ROOT ||
  "site-dist";
/** The arguments that are not flags: extra pages. */
export const extraArgs = argv.filter((a) => !a.startsWith("--"));
/** A flag's value (`--only=demo/`), or the fallback. */
export const flag = (name, fallback = "") =>
  (argv.find((a) => a.startsWith(`--${name}=`)) || "").slice(name.length + 3) ||
  fallback;
export const REMOTE = /^https?:\/\//.test(rootArg);
export const ROOT = REMOTE
  ? rootArg.replace(/\/+$/, "")
  : path.resolve(rootArg);
export const SITE_DIR = path.resolve(
  fileURLToPath(new URL("../../design/", import.meta.url)),
);

/** The URL of one page of the target. `p` is a path under the root, with an optional query or hash. */
export const pageUrl = (p, root = ROOT) =>
  REMOTE ? `${root}/${p.replace(/^\/+/, "")}` : `file://${root}/${p}`;

/** A page that only sends the visitor elsewhere (`<meta http-equiv="refresh">`) is a redirect, not a page: it has no
 *  design to audit. */
const isRedirect = (file) =>
  /<meta[^>]+http-equiv="refresh"/i.test(fs.readFileSync(file, "utf8"));

/** `pages()` without `--only` is every page under the root. With `--only=docs/` it is the pages whose path starts
 *  with it, and the files the audits read for colors, links and fonts (`sourceFiles()`) are those pages and the
 *  files they load, so the old pages and styles beside them are left out. */
const only = () => flag("only");

export function pages(root = ROOT) {
  if (REMOTE) return [];
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (d) => {
    for (const e of fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (
        e.name.startsWith(".") ||
        e.name === "node_modules" ||
        e.name === "fonts"
      )
        continue;
      const p = path.join(d, e.name);
      if (legacy(root, p)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html") && !isRedirect(p))
        out.push(path.relative(root, p));
    }
  };
  walk(root);
  // index.html first, then the rest in folder order
  return out
    .filter((p) => p.startsWith(only()))
    .sort((a, b) =>
      a === "index.html" ? -1 : b === "index.html" ? 1 : a.localeCompare(b),
    );
}

/** Every page the audit looks at: the target's own pages and the extra paths from the command line. */
export const allPageList = (extra = extraArgs) => [...pages(), ...extra];

/** With `--only`: the selected pages, and the local style sheets and scripts they name (`href` and `src`), found
 *  from the page's own folder. `fonts.css` is left out like in a full scan. */
function loadedFiles(root) {
  const files = new Set();
  for (const page of pages(root)) {
    const file = path.join(root, page);
    files.add(file);
    const html = fs.readFileSync(file, "utf8");
    for (const m of html.matchAll(
      /(?:href|src)="([^"#?]+\.(?:css|js))(?:[?#][^"]*)?"/g,
    )) {
      if (/^(https?:|\/\/|data:)/.test(m[1])) continue;
      const target = path.resolve(path.dirname(file), m[1]);
      if (
        target.startsWith(root) &&
        fs.existsSync(target) &&
        path.basename(target) !== "fonts.css"
      )
        files.add(target);
    }
  }
  return [...files];
}

/** The css, html and js files under a folder target (nothing for an address), `fonts/` left out.
 *  `withLegacy` also returns the LEGACY pages: the bans on a left or right edge bar apply to every page. */
export function sourceFiles(root = ROOT, { withLegacy = false } = {}) {
  const files = [];
  if (REMOTE || !fs.existsSync(root)) return files;
  if (only()) return loadedFiles(root);
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (
          !/^(fonts|node_modules|\.)/.test(e.name) &&
          (withLegacy || !legacy(root, p))
        )
          walk(p);
      } else if (
        /\.(css|html|js)$/.test(e.name) &&
        e.name !== "fonts.css" &&
        (withLegacy || !legacy(root, p))
      )
        files.push(p);
    }
  };
  walk(root);
  return files;
}

// A left or right edge bar, two ways to draw one. The patterns are written from parts so that this file does not
// hold a banned rule as one string.
const SIDE_SHADOW = new RegExp(
  ["inset", "\\s+-?[0-9.]+(?:px|rem|em)", "\\s+0(?:px)?", "\\s+0"].join(""),
);
const SIDE_BORDER = new RegExp(
  'border-(?:left|right|inline-start|inline-end)(-width)?\\s*:\\s*([^;}"]*)',
  "g",
);
const NO_WIDTH = /^(?:none|hidden|0(?:px|rem|em)?|initial|unset)\b/;
/** The width in px of a border declaration's value, `0` for no border, Infinity when no width can be read. */
function borderWidth(value) {
  const v = value
    .trim()
    .replace(/!important$/, "")
    .trim();
  if (NO_WIDTH.test(v)) return 0;
  const m = v.match(/(?:^|\s)(\d*\.?\d+)(px|rem|em)\b/);
  if (m) return Number(m[1]) * (m[2] === "px" ? 1 : 16);
  return Infinity; // thin, medium, thick or a variable: no width to trust
}
/**
 * The side bars in one source text (css or html), as problem lines. `maxPx` is the widest left or right border
 * that is allowed: -1 means no left or right border declaration at all (the site), 1 allows a 1px neutral divider (the docs). An inset side
 * shadow is banned at any width.
 */
export function sideBarProblems(text, rel, { maxPx = -1 } = {}) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [];
  if (SIDE_SHADOW.test(css)) out.push(`${rel}: an inset edge bar`);
  for (const m of css.matchAll(SIDE_BORDER))
    if (borderWidth(m[2]) > maxPx)
      out.push(
        `${rel}: a left or right border wider than ${Math.max(maxPx, 0)}px (${m[0].trim()})`,
      );
  return out;
}

/**
 * The end of an audit. `name` is the audit, `count` the pages it looked at, `problems` the lines to print.
 * Sets the exit code: 1 for a problem, 1 for zero pages.
 */
export function finish(name, count, problems = []) {
  console.log(`${name}: ${count} pages checked`);
  if (!count) {
    console.log(`${name}: zero pages under ${ROOT}, so nothing was checked`);
    process.exitCode = 1;
  }
  if (problems.length) {
    console.log(problems.join("\n"));
    process.exitCode = 1;
  } else if (count) console.log(`${name}: no problems`);
}

// `startMs`: how long Chrome gets to write its port. The first start on a cold CI runner can take well over 12 s.
export async function launch({ tag = "audit", startMs = 60_000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ds-${tag}-`));
  const chrome = spawn(
    process.env.CHROME_BIN || "google-chrome",
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      ...(process.env.CI ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let port = 0;
  let exit = "";
  const deadline = performance.now() + startMs;
  while (!port && !exit && performance.now() < deadline) {
    try {
      port =
        Number(
          fs
            .readFileSync(path.join(dir, "DevToolsActivePort"), "utf8")
            .split("\n")[0],
        ) || 0;
    } catch {
      /* not written yet */
    }
    if (port) break;
    if (chrome.exitCode !== null) exit = `, exit code ${chrome.exitCode}`;
    else if (chrome.signalCode) exit = `, killed by ${chrome.signalCode}`;
    else await sleep(100);
  }
  if (!port) {
    chrome.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `Chrome did not start (no DevToolsActivePort in ${dir})${exit}`,
    );
  }
  const base = `http://127.0.0.1:${port}`;
  let ws;
  for (let i = 0; i < 60 && !ws; i += 1) {
    try {
      const p = (await (await fetch(`${base}/json`)).json()).find(
        (t) => t.type === "page",
      );
      if (p) ws = new WebSocket(p.webSocketDebuggerUrl);
    } catch {
      /* not ready */
    }
    if (!ws) await sleep(250);
  }
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let id = 0;
  const pend = new Map();
  const listeners = new Set();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (pend.has(m.id)) {
      pend.get(m.id)(m);
      pend.delete(m.id);
    }
    for (const f of listeners) f(m);
  });
  const send = (method, params = {}) =>
    new Promise((r) => {
      id += 1;
      pend.set(id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  // A signed-in panel: `AUDIT_COOKIE=cm=<token>` is sent with every request to the address under audit.
  if (REMOTE && process.env.AUDIT_COOKIE) {
    const [name, ...value] = process.env.AUDIT_COOKIE.split("=");
    await send("Network.setCookie", {
      name,
      value: value.join("="),
      url: ROOT,
    });
  }
  const close = async () => {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await Promise.race([gone, sleep(3000)]);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* a child still holds a file */
    }
  };
  return {
    port,
    base,
    ws,
    send,
    close,
    onMessage: (f) => listeners.add(f),
    dir,
  };
}
