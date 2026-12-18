/**
 * Build the rebrand site into site-dist/ from site/.
 * Run: npm run site:build
 *
 * The design audits (scripts/ds/) open site-dist/ in a browser, so it holds
 * what a visitor would get: every page, tokens.css, fonts.css and fonts/.
 * Nothing is rewritten here. The pages themselves arrive with the redesign
 * tasks, this step only puts them where the audits and CI can find them.
 * docs/ is the published site today and is not touched.
 */
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE = new URL("../site/", import.meta.url);
const DEFAULT_OUT = new URL("../site-dist/", import.meta.url);

/** Copy `site/` to `out`, replacing whatever was there. */
export function buildSite(out: URL = DEFAULT_OUT, source: URL = SOURCE): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(fileURLToPath(source), fileURLToPath(out), { recursive: true });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildSite();
  console.log("site-dist/ built from site/");
}
