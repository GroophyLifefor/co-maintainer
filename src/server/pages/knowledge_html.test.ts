/** Pins the Knowledge page's HTML, with and without a build and a viewer. */
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { inPermitScope, setAnswers } from "../allows.ts";
import type { repoKnowledge } from "../../services/dashboard.ts";
import { renderKnowledge } from "./knowledge.ts";

type Data = Awaited<ReturnType<typeof repoKnowledge>>;

const NOW = Date.parse("2026-03-01T12:00:00.000Z");

const doc = (id: string, bytes: number) => ({
  id,
  title: `Guide <${id}>`,
  covers: `Rules & "notes" of ${id}`,
  bytes,
  text: `# ${id}\n\nKeep **helpers** honest </textarea>.`,
});

const built = {
  repo: {
    full_name: "acme/widgets",
    knowledge_built_at: "2026-02-20T08:00:00.000Z",
  },
  drift: {
    prs_since: 1,
    prs_updated: 2,
    commits_since: 500,
    files_changed: 300,
    as_of: "2026-03-01T11:00:00.000Z",
  },
  docs: [doc("guide", 512), doc("style", 4096)],
} as unknown as Data;

const unbuilt = {
  repo: { full_name: "acme/widgets", knowledge_built_at: null },
  drift: null,
  docs: [],
} as unknown as Data;

const noDrift = { ...built, drift: null } as unknown as Data;

/** The page's own part exactly as served: every tag, class and the page
 * script. The shell around it is left out. */
async function page(t: TestContext, render: () => Response): Promise<string> {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const html = await render().text();
  const from = html.indexOf('<div class="ds">');
  const to = html.indexOf("</script>", html.indexOf("<script>\n// A control"));
  assert.ok(from >= 0 && to > from);
  return html.slice(from, to + "</script>".length) + "\n";
}

const expected = (name: string) =>
  readFileSync(new URL(`./knowledge_${name}.expected.xml`, import.meta.url), {
    encoding: "utf8",
  });

/** A signed in user who holds no permission at all. */
const readOnly = (render: () => Response) => () =>
  inPermitScope(() => {
    setAnswers({ plain: new Set(), repos: new Map(), teams: new Set() });
    return render();
  });

test("a built page with an open document renders the same HTML", async (t) => {
  const html = await page(t, () => renderKnowledge("ada", built, "guide"));
  assert.equal(html, expected("viewing"));
});

test("a page that was never built renders the same HTML", async (t) => {
  const html = await page(t, () => renderKnowledge("ada", unbuilt));
  assert.equal(html, expected("unbuilt"));
});

test("a user who may not sync or clear gets the same HTML", async (t) => {
  const render = () => renderKnowledge("ada", noDrift, "gone");
  assert.equal(await page(t, readOnly(render)), expected("read_only"));
});

test("a never built page without permissions renders the same HTML", async (t) => {
  const render = () => renderKnowledge("ada", unbuilt);
  assert.equal(await page(t, readOnly(render)), expected("unbuilt_read_only"));
});
