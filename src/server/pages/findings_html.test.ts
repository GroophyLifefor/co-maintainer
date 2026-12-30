/** Pins the whole HTML of the Findings lists, from the page heading to the
 * page script, and the whole `<title>` and menu around it. The expected page
 * is in `findings_html.expected.xml`. */
import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { test } from "node:test";
import { configPath, writeUserConfig } from "../../config.ts";
import { isolateTestFile } from "../../testing/locations.ts";
import type { FindingListRow } from "../../store/finding_list.ts";
import { renderFindings } from "./findings.ts";

isolateTestFile();

const EXPECTED = new URL("./findings_html.expected.xml", import.meta.url);

function row(id: string, patch: Partial<FindingListRow>): FindingListRow {
  return {
    id,
    repo: "acme/widgets",
    pr_number: 136,
    pr_title: "Rename <format> to formatDuration",
    review_kind: "pr",
    job_id: `job-${id}`,
    head_sha: "abc1234",
    round: 2,
    severity: "P1",
    title: "[P1 · blocking] `src/time.ts`: wrong unit",
    path: "src/time.ts",
    line_from: 4,
    line_to: 6,
    state: "open",
    close_reason: null,
    reviewed_at: "2026-01-02T03:04:05.000Z",
    ...patch,
  } as FindingListRow;
}

const ROWS = [
  row("pr", {}),
  row("push", {
    pr_number: null,
    pr_title: null,
    review_kind: "push",
    severity: "P3",
    state: "closed",
    close_reason: "fixed",
  }),
  row("remote", {
    pr_number: null,
    pr_title: null,
    review_kind: "remote",
    path: null,
    line_from: null,
    line_to: null,
    state: "closed",
  }),
  row("cli", { pr_number: null, pr_title: null, review_kind: "cli" }),
];

/** The page without the parts the shell owns (styles, client script). */
async function page(data: Parameters<typeof renderFindings>[1]) {
  const html = await renderFindings("ada", data).text();
  const title = html.match(/<title>.*?<\/title>/)![0];
  const main = html.slice(
    html.indexOf('<main class="main"'),
    html.indexOf("</main>"),
  );
  const current = [...html.matchAll(/<a [^>]*aria-current="page"[^>]*>/g)]
    .map((found) => found[0])
    .join("\n");
  return `${title}\n${current}\n${main}`;
}

test("the findings lists render the same HTML", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-01-10T00:00:00.000Z"),
  });
  await writeUserConfig({ auth: "gh", ai: "none", reviewBlocking: "severity" });
  const pages = [
    // Every filter and chip, a page in the middle, across repositories.
    await page({
      query: {
        severity: "P1",
        state: "all",
        pr: 136,
        file: 'src/"time"',
        q: "<unit>",
        repo: "acme/widgets",
        days: 30,
        author: "octo",
        source: "extension",
        page: 2,
      },
      items: ROWS,
      total: 80,
      repos: ["acme/gadgets", "acme/widgets"],
    }),
    // A repository tab, unfiltered, on one page.
    await page({
      repo: "acme/widgets",
      query: { state: "open", page: 1 },
      items: ROWS,
      total: 4,
      repos: [],
    }),
    await page({
      query: { state: "open", page: 1 },
      items: [],
      total: 0,
      repos: [],
    }),
    await page({
      repo: "acme/widgets",
      query: { state: "closed", page: 1 },
      items: [],
      total: 0,
      repos: [],
    }),
    // Every repository, unfiltered, with rows.
    await page({
      query: { state: "open", page: 1 },
      items: ROWS,
      total: 4,
      repos: ["acme/gadgets", "acme/widgets"],
    }),
    // A repository tab with every chip, on a page in the middle.
    await page({
      repo: "acme/widgets",
      query: { state: "open", pr: 136, days: 30, author: "octo", page: 2 },
      items: ROWS,
      total: 80,
      repos: [],
    }),
  ];
  const got = `${pages.join("\n<!-- next page -->\n")}\n`;
  if (process.env.UPDATE_EXPECTED) writeFileSync(EXPECTED, got);
  assert.equal(got, readFileSync(EXPECTED, "utf8"));
});

test("the findings list reads the config file once per page", async (t) => {
  await writeUserConfig({ auth: "gh", ai: "none", reviewBlocking: "severity" });
  const read = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    read.mock.restore();
    syncBuiltinESMExports();
  });
  renderFindings("ada", {
    query: { state: "open", page: 1 },
    items: ROWS,
    total: 4,
    repos: [],
  });
  const reads = read.mock.calls.filter(
    (call) => call.arguments[0] === configPath(),
  );
  assert.equal(reads.length, 1);
});

test("a config file that cannot be read fails the findings list", () => {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), "{");
  assert.throws(
    () =>
      renderFindings("ada", {
        query: { state: "open", page: 1 },
        items: ROWS,
        total: 4,
        repos: [],
      }),
    /^Error: Could not read config .*config\.json: SyntaxError/,
  );
});
