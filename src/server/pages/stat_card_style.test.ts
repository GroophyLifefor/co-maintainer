/** The stat card title is `<div class="top">`. A leftover global `.top`
 * rule from the old top bar painted it white with a bottom border, which
 * showed as a white strip in dark mode. No rule outside `.stat` may target a
 * bare `.top`. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const css = readFileSync(
  join(import.meta.dirname, "styles.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

/** The page rules still spell their colors with the old variable names
 * (`--card`, `--muted`, `--em-bg`). Those names point at the design tokens, in
 * one block for the light page and any `data-theme="dark"` part, so the dark
 * theme is the tokens' and no rule carries a color of its own. */
test("the old color names point at tokens, light and dark", () => {
  const block = [...css.matchAll(/([^{}]+)\{([^}]*--card:[^}]*)\}/g)].find(
    (m) => m[1]!.includes(":root"),
  );
  if (!block) throw new Error("no block defines --card");
  const selectors = block[1]!.split(",").map((s) => s.trim());
  if (!selectors.includes('[data-theme="dark"]')) {
    throw new Error(`the names miss a dark part: ${selectors}`);
  }
  // punctuation: code, a CSS block is split into its declarations at the semicolon
  for (const line of block[2]!
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (!/^--[\w-]+:\s*var\(--[\w-]+\)$/.test(line)) {
      throw new Error(`not a token reference: ${line}`);
    }
  }
});

test("no rule paints a color of its own: tokens only", () => {
  const raw = css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g) ?? [];
  // The tokens and the embedded fonts sit in front of these rules at build time,
  // this file holds only the dashboard's own rules.
  if (raw.length > 0) throw new Error(`raw colors: ${raw.join(" ")}`);
});

test("no left or right edge bar", () => {
  const bars = css.match(/border-(left|right)\s*:|inset\s+-?\d+px\s+0/g) ?? [];
  if (bars.length > 0) throw new Error(`edge bars: ${bars.join(" ")}`);
});

test("no global .top rule can restyle the stat card title", () => {
  const offenders: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = match[1]!.split(",").map((s) => s.trim());
    for (const selector of selectors) {
      if (
        /(^|\s)\.top\b/.test(selector) &&
        !/\.stat\s+\.top\b/.test(selector)
      ) {
        offenders.push(selector);
      }
    }
  }
  if (offenders.length > 0) {
    throw new Error(`global .top rules: ${offenders.join(" | ")}`);
  }
});

/** An older `.bars i` rule stretched every column of the Usage page's daily
 * cost chart, so its bars hung from the top. Only the design system rules may
 * target the chart. */
test("no rule outside the design system can restyle the cost chart", () => {
  const offenders = [...css.matchAll(/([^{}]+)\{[^}]*\}/g)]
    .flatMap((m) => m[1]!.split(",").map((s) => s.trim()))
    .filter((s) => /\.bars(?![\w-])/.test(s) && !s.startsWith(".ds "));
  if (offenders.length > 0) {
    throw new Error(`rules outside .ds: ${offenders.join(" | ")}`);
  }
});
