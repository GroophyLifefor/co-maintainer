/** Builds `.ts` modules that export static assets as strings.
 *
 * Node cannot import arbitrary extensions as text, so assets are embedded at
 * authoring time instead. Run after
 * editing `src/server/pages/styles.css`, `client.js`, the SVGs under
 * `src/server/pages/icons/`, `design/tokens.css` or the fonts under `design/fonts/`:
 *   node scripts/embed_assets.mjs
 *
 * The served stylesheet is three files in one: `design/tokens.css` (the design
 * system tokens, the only copy), `design/fonts.css` with the fonts under
 * `design/fonts/`, and `styles.css`. The dashboard has no token or font of its
 * own, `scripts/ds/check-tokens.mjs` keeps the token copy honest.
 *
 * Fonts: `design/fonts.css` refers to each `.woff2` as `url("fonts/<name>")`. The
 * build swaps that for a base64 data URI so the served stylesheet carries the
 * font inline and makes no extra request.
 *
 * Icons: every `.svg` in `icons/` becomes one `<symbol id="i-<name>">` inside
 * a single hidden `<svg>` sprite. `ui.ts` renders an icon as
 * `<svg class="ic"><use href="#i-<name>"></svg>`.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url)) + "/..";

/** Replaces `url("fonts/<name>.woff2")` with a base64 data URI for every font
 * file `design/fonts.css` uses. */
function inlineFonts(css) {
  const fontsDir = join(ROOT, "design/fonts");
  const files = readdirSync(fontsDir).filter((name) => name.endsWith(".woff2"));
  if (files.length === 0) throw new Error(`no .woff2 files in ${fontsDir}`);
  let out = css;
  for (const name of files) {
    const data = readFileSync(join(fontsDir, name)).toString("base64");
    const needle = `url("fonts/${name}")`;
    // a font file no rule uses (a weight the site does not load) is not embedded
    if (!out.includes(needle)) continue;
    // punctuation: code, a data URI puts a semicolon before base64
    out = out.split(needle).join(`url("data:font/woff2;base64,${data}")`);
  }
  if (/url\("fonts\//.test(out)) {
    throw new Error(
      "design/fonts.css names a font that is not in design/fonts/",
    );
  }
  return out;
}

/** `design/tokens.css` and `design/fonts.css` in front of the dashboard rules. */
function withDesignSystem(css) {
  const tokens = readFileSync(join(ROOT, "design/tokens.css"), "utf8");
  const fonts = readFileSync(join(ROOT, "design/fonts.css"), "utf8");
  return `${tokens}\n${inlineFonts(fonts)}\n${css}`;
}

const TARGETS = [
  {
    source: "src/server/pages/styles.css",
    module: "src/server/pages/styles.ts",
    name: "styles",
    transform: withDesignSystem,
  },
  {
    source: "src/server/pages/client.js",
    module: "src/server/pages/client.ts",
    name: "client",
  },
];

for (const target of TARGETS) {
  const raw = readFileSync(join(ROOT, target.source), "utf8");
  const content = target.transform ? target.transform(raw) : raw;
  const body = JSON.stringify(content);
  const out =
    `/** Generated from ${target.source} by scripts/embed_assets.mjs, do not edit. */\n` +
    `export const ${target.name} = ${body};\n`;
  writeFileSync(join(ROOT, target.module), out);
  console.log(`${target.module}: ${content.length} chars`);
}

const iconsDir = join(ROOT, "src/server/pages/icons");
const iconNames = readdirSync(iconsDir)
  .filter((name) => name.endsWith(".svg"))
  .map((name) => name.slice(0, -".svg".length))
  .sort();
if (iconNames.length === 0) throw new Error(`no .svg files in ${iconsDir}`);

function symbolFor(name) {
  const svg = readFileSync(join(iconsDir, `${name}.svg`), "utf8");
  const viewBox = /viewBox="([^"]+)"/.exec(svg)?.[1] ?? "0 0 24 24";
  const inner = svg
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[\s\S]*?<svg[^>]*>/, "")
    .replace(/<\/svg>[\s\S]*$/, "")
    .trim();
  return (
    `<symbol id="i-${name}" viewBox="${viewBox}" fill="none" ` +
    `stroke="currentColor" stroke-width="2" stroke-linecap="round" ` +
    `stroke-linejoin="round">${inner}</symbol>`
  );
}
// punctuation: code, a CSS style attribute needs semicolons between declarations

const sprite =
  `<svg xmlns="http://www.w3.org/2000/svg" ` +
  `style="position:absolute;width:0;height:0;overflow:hidden" aria-hidden="true">` +
  iconNames.map(symbolFor).join("") +
  `</svg>`;

const iconsOut =
  `/** Generated from src/server/pages/icons/*.svg by scripts/embed_assets.mjs, do not edit. */\n` +
  `export const iconNames: readonly string[] = JSON.parse(${JSON.stringify(
    JSON.stringify(iconNames),
  )});\n` +
  `export const sprite = ${JSON.stringify(sprite)};\n`;
writeFileSync(join(ROOT, "src/server/pages/icons.ts"), iconsOut);
console.log(`src/server/pages/icons.ts: ${iconNames.length} icons`);
