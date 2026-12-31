import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderCatalog } from "./catalog.ts";
import { dsBadge } from "./ds.ts";
import { iconNames } from "./icons.ts";
import { escapeHtml } from "./layout.ts";

test("the component gallery renders the same markup, section by section", async () => {
  const page = await renderCatalog().text();
  const main = page.slice(
    page.indexOf("<main>") + "<main>".length,
    page.indexOf("</main>"),
  );
  // The icon list grows with the icon set, so it is compared apart.
  const icons = iconNames
    .map((name) => dsBadge("", escapeHtml(name), { icon: name }))
    .join("");
  assert.ok(main.includes(icons), "the gallery lists every icon in order");
  const pinned = main
    .replace(icons, "{icons}")
    .replace(`Icons (${iconNames.length})`, "Icons ({count})");
  const expected = readFileSync(
    new URL("./catalog.expected.xml", import.meta.url),
    "utf8",
  );
  assert.equal(`${pinned}\n`, expected.replaceAll("\r\n", "\n"));
});
