/** Pins the Add repository page's HTML: the notice, the picker, the policy
 * choices and the plan script. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { configPath } from "../../config.ts";
import { withIsolatedHome } from "../../testing/isolated_home.ts";
import { renderAddRepo } from "./add_repo.ts";

type Picker = Parameters<typeof renderAddRepo>[1];

const repo = (account: string, name: string, alreadyActive = false) => ({
  fullName: `${account}/${name}`,
  account,
  alreadyActive,
});

const CASES: Record<string, { config?: string; picker: Picker }> = {
  // Two accounts with their repositories interleaved, one already added.
  repos: {
    picker: {
      repos: [
        repo("acme", "widgets"),
        repo("ada<b>", 'x"y'),
        repo("acme", "gone", true),
      ],
    },
  },
  error_link: {
    config: JSON.stringify({ reviewPolicy: { drafts: false } }),
    picker: {
      repos: [],
      error: "No <App> yet",
      errorLink: "/settings/github?a=1&b=2",
    },
  },
  error: {
    config: JSON.stringify({ reviewPolicy: "maintainers" }),
    picker: {
      repos: [repo("acme", "gone", true)],
      error: "GitHub did not answer",
    },
  },
};

function setConfig(text: string): void {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), text);
}

/** The page's own part exactly as served. The shell around it is left out.
 * The plan script stands as its hash, with its one line of data kept. */
async function page(picker: Picker): Promise<string> {
  const html = await renderAddRepo("ada", picker).text();
  const from = html.indexOf('<div class="ds">');
  const open = html.indexOf("<script>\nvar plan", from);
  const close = html.indexOf("</script>", open);
  assert.ok(from >= 0 && open > from && close > open);
  const script = html.slice(open, close);
  const data = /^var POLICY = (.*);$/m.exec(script)![1]!;
  const hash = createHash("sha256")
    .update(script.replace(data, ""))
    .digest("hex");
  return `${html.slice(from, open)}<script sha256="${hash}">\n${data}\n</script>\n`;
}

const expectedFile = (name: string) =>
  new URL(`./add_repo_${name}.expected.xml`, import.meta.url);

for (const [name, { config, picker }] of Object.entries(CASES)) {
  test(`the add repository page renders the same HTML: ${name}`, async () => {
    await withIsolatedHome(async () => {
      if (config) setConfig(config);
      const actual = await page(picker);
      assert.equal(actual, readFileSync(expectedFile(name), "utf8"));
    });
  });
}

test("a config that cannot be read still fails the page", async () => {
  await withIsolatedHome(async () => {
    setConfig("{");
    assert.throws(
      () => renderAddRepo("ada", { repos: [] }),
      /Could not read config/,
    );
  });
});
