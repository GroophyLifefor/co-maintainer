/** The docs build writes the roles table from the permission list.
 *
 * The build runs in a throwaway copy of the repository, so a changed
 * permission list never reaches the real `docs/`. What is expected: one page
 * under `docs/docs/` has a table with the columns `Admin`, `Team lead` and
 * `Member` and one row per permission, and the page explains the roles. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PERMISSIONS } from "../ee/rbac/permissions.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

type Page = { slug: string; html: string; rows: string[][] };

function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#39;|&#x27;|&apos;|&rsquo;|&#8217;|’/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** The roles table of a page: each row as job, Admin, Team lead, Member. */
function rolesTable(html: string): string[][] | undefined {
  for (const [table] of html.matchAll(/<table\b[\s\S]*?<\/table>/g)) {
    const rows = [...table.matchAll(/<tr\b[\s\S]*?<\/tr>/g)].map(([row]) =>
      [...row.matchAll(/<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/g)].map((cell) =>
        plain(cell[2]!),
      ),
    );
    const head = (rows[0] ?? []).map((cell) => cell.toLowerCase());
    const at = ["admin", "team lead", "member"].map((c) => head.indexOf(c));
    if (at.some((index) => index < 0)) continue;
    return rows
      .slice(1)
      .filter((cells) => cells.length === head.length)
      .map((cells) => [
        cells[0]!,
        ...at.map((index) => cells[index]!.toLowerCase()),
      ]);
  }
  return undefined;
}

/** Builds the docs of a copy of the repository, after running `change` on the
 * copy's permission list and roles, and returns the pages with the table. */
function build(change: string): {
  pages: Page[];
  md: (slug: string) => string;
} {
  const dir = mkdtempSync(join(tmpdir(), "cm-roles-docs-"));
  try {
    cpSync(ROOT, dir, {
      recursive: true,
      filter: (source) => !["node_modules", ".git"].includes(basename(source)),
    });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    writeFileSync(
      join(dir, "roles_build.mjs"),
      [
        `import { PERMISSIONS, ROLES } from "./ee/rbac/permissions.ts"`,
        `import { buildDocs } from "./scripts/build_docs.ts"`,
        change,
        `await buildDocs({ fetchAssets: false, quiet: true })`,
      ].join("\n"),
    );
    execFileSync(process.execPath, ["roles_build.mjs"], {
      cwd: dir,
      stdio: "pipe",
    });
    const out = join(dir, "docs", "docs");
    const pages = readdirSync(out)
      .filter((file) => file.endsWith(".html"))
      .flatMap((file) => {
        const html = readFileSync(join(out, file), "utf8");
        const rows = rolesTable(html);
        return rows ? [{ slug: file.slice(0, -5), html, rows }] : [];
      });
    const sources = new Map(
      pages.map(({ slug }) => [
        slug,
        readFileSync(join(dir, "docs", "md", `${slug}.md`), "utf8"),
      ]),
    );
    return { pages, md: (slug) => sources.get(slug)! };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the docs build writes a roles table of 16 rows, and it is committed", () => {
  const { pages, md } = build("");
  assert.equal(pages.length, 1, "one docs page has the roles table");
  const [page] = pages;
  assert.equal(page!.rows.length, 16);
  assert.equal(PERMISSIONS.length, 16);
  const committed = readFileSync(
    join(ROOT, "docs", "md", `${page!.slug}.md`),
    "utf8",
  );
  assert.equal(committed, md(page!.slug), "run docs:build and commit");
  const main = /<main\b[\s\S]*?<\/main>/.exec(page!.html)?.[0] ?? page!.html;
  const words = plain(main.replace(/<table\b[\s\S]*?<\/table>/g, " "));
  for (const word of [
    /\badmins?\b/i,
    /\bteam leads?\b/i,
    /\bmembers?\b/i,
    /\bteams\b/i,
    /\borg(anization)?\b/i,
    /GitHub/,
  ]) {
    assert.match(words, word);
  }
});

test("the docs table follows the permission list and the roles", () => {
  const before = build("").pages[0]?.rows;
  assert.ok(before, "a docs page has the roles table");

  const fewer = build(
    `PERMISSIONS.splice(PERMISSIONS.findIndex((p) => p.name === "mcp.manage"), 1)`,
  ).pages[0]?.rows;
  assert.equal(fewer?.length, 15);

  const changed = build(
    [
      `const lead = ROLES.find((r) => r.id === "lead")`,
      `lead.grants = lead.grants.filter((g) => g.permission !== "repo.sync")`,
    ].join("\n"),
  ).pages[0]?.rows;
  assert.equal(changed?.length, 16);
  const moved = changed!.flatMap((row, i) =>
    row.join("|") === before[i]!.join("|") ? [] : [[before[i]!, row]],
  );
  assert.equal(moved.length, 1, "one row follows the Team lead's list");
  const [was, now] = moved[0]!;
  assert.equal(was![2], "own team's repositories");
  assert.equal(now![2], "no");
});
