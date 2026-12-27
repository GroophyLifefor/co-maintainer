/** The co-maintainer MCP docs page tells a server owner how to open the server
 * to the MCP: the setting and the token permission. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const DOCS = new URL("../docs/md/", import.meta.url);

test("the co-maintainer MCP docs page has a server section", () => {
  const sections = readdirSync(DOCS)
    .filter((name) => name.endsWith(".md"))
    .map((name) => readFileSync(new URL(name, DOCS), "utf8"))
    .filter((page) => page.includes("co-maintainer MCP"))
    .flatMap((page) => page.split(/^(?=## )/m))
    .filter((section) => /^## .*server/i.test(section));
  assert.ok(
    sections.some(
      (section) =>
        section.includes("co-maintainer MCP access") &&
        section.includes("mcp:read"),
    ),
    "no server section names the setting and the mcp:read permission",
  );
});
