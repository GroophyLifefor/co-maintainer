/** Pins the Repositories page's HTML: the lead, the setup banner, the returned
 * repositories and their script, the tabs, the search and the table. */
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Permission } from "../../../ee/rbac/permissions.ts";
import { withIsolatedHome } from "../../testing/isolated_home.ts";
import { inPermitScope, setAnswers } from "../allows.ts";
import { renderHome } from "./home.ts";

type Args = Parameters<typeof renderHome>;

const rows: Args[1] = [
  {
    fullName: "acme/widgets",
    state: "reviewing",
    autoOn: true,
    knowledge: "Needs update",
    knowledgeAt: "2026-01-02T03:04:05.000Z",
    reviews: "12",
    failed: 2,
    cost: "$1.20",
  },
  {
    fullName: "acme/gadgets",
    state: "paused",
    autoOn: false,
    knowledge: "Ready",
    knowledgeAt: "2026-02-01T00:00:00.000Z",
    reviews: "0",
    failed: 1,
    cost: "-",
  },
  {
    fullName: "ada<b>/x",
    state: "setup-failed",
    autoOn: true,
    fromCli: true,
    knowledge: "Not built",
    reviews: "0",
    failed: 0,
    cost: "-",
  },
];

const checklist: Args[2] = [
  { id: "a", title: "A", detail: "done step", done: true, href: "/a" },
  { id: "b", title: "B", detail: "Add a <key>", done: false, href: "/b" },
] as unknown as Args[2];

const CASES: Record<
  string,
  { args: Args; permissions?: Permission[] | undefined }
> = {
  // Every part at once, with a search and a tab chosen.
  full: {
    args: [
      "ada",
      rows,
      checklist,
      { q: "a&b", status: "paused", total: 4, reviewing: 1 },
      ["acme/back", 'ada/"q"'],
    ],
  },
  // Setup finished and repositories listed: no banner, no setup button.
  set_up: {
    args: [
      "ada",
      rows,
      checklist.map((item) => ({ ...item, done: true })),
      { q: "a", status: "all", total: 3, reviewing: 1 },
    ],
  },
  none: {
    args: ["ada", [], [], { q: "", status: "all", total: 0, reviewing: 0 }],
  },
  no_match: {
    args: [
      "ada",
      [],
      checklist,
      { q: "zzz", status: "reviewing", total: 1, reviewing: 1 },
    ],
  },
  // A user who may neither manage repositories nor open a page.
  read_only: {
    args: [
      "ada",
      [],
      checklist,
      { q: "", status: "other", total: 0, reviewing: 0 },
      ["acme/back"],
    ],
    permissions: [],
  },
};

/** The page's own part exactly as served. The shell around it is left out. */
async function page(args: Args, permissions?: Permission[]): Promise<string> {
  const response = inPermitScope(() => {
    if (permissions) {
      setAnswers({
        plain: new Set(permissions),
        repos: new Map(),
        teams: new Set(),
      });
    }
    return renderHome(...args);
  });
  const html = await response.text();
  const from = html.indexOf('<div class="ds">');
  const to = html.indexOf("</main>", from);
  assert.ok(from >= 0 && to > from);
  return `${html.slice(from, to).trimEnd()}\n`;
}

for (const [name, { args, permissions }] of Object.entries(CASES)) {
  test(`the repositories page renders the same HTML: ${name}`, async (t) => {
    t.mock.timers.enable({
      apis: ["Date"],
      now: Date.parse("2026-03-01T00:00:00.000Z"),
    });
    await withIsolatedHome(async () => {
      const expected = new URL(`./home_${name}.expected.xml`, import.meta.url);
      assert.equal(
        await page(args, permissions),
        readFileSync(expected, "utf8"),
      );
    });
  });
}
