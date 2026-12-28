/** No field description in the dashboard is a paragraph. Every settings and
 * setup page is rendered and the text under each field is measured as a person
 * reads it, so a sentence put together from parts counts in full. Links are left
 * out: a "Learn more" costs nothing. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { withDashboard, type PageGet } from "../../testing/dashboard_pages.ts";
import { activateRepo } from "../../store/repos.ts";
import { TEMPLATE_INFO } from "../../services/review_policy.ts";
import { POLICY_NOTES } from "./repo_settings.ts";
import { getAppDb } from "../../store/app_db.ts";
import { readInstallId } from "../../../ee/license/bind.ts";
import { iso, makeTestSigner } from "../../../ee/simulate/license_signer.ts";

const LIMIT = 160;
const DAY = 86_400_000;

const PAGES = [
  "/settings",
  "/settings/ai",
  "/settings/github",
  "/settings/defaults",
  "/settings/remote",
  "/settings/server",
  "/settings/sign-in",
  "/settings/extensions",
  "/settings/danger",
  "/settings/license",
  "/settings/account",
  "/settings/roles",
  "/settings/audit",
  "/settings/teams",
  "/settings/teams/1",
  "/setup",
  "/repos/new",
  "/repos/acme/widgets/settings",
];

/** Hints the server sends empty and the page's script fills, with every text
 * the script can put there. */
const FILLED: Record<string, string[]> = {
  "policy-desc": [
    ...TEMPLATE_INFO.map((item) => item.description),
    ...Object.values(POLICY_NOTES),
  ],
};

/** The lines that describe a field: its hint, the line under a switch and the
 * line under a radio choice. Page messages (`hint body`) and warnings
 * (`hint warn`) describe no field. */
const DESCRIPTIONS = [
  /<(p|div) class="hint(?: wide)?"[^>]*>([\s\S]*?)<\/\1>/g,
  /<div class="txt"><label [^>]*>[^<]*<\/label><(span)>([\s\S]*?)<\/span>/g,
  /<label class="choice"><input [^>]*><b>[^<]*<\/b><(span)>([\s\S]*?)<\/span>/g,
];

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

/** What a person reads: no links, no tags, one space between words. */
function visible(html: string): string {
  return html
    .replace(/<a [\s\S]*?<\/a>/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (entity) => ENTITIES[entity]!)
    .replace(/\s+/g, " ")
    .trim();
}

/** The name of the field a description at `at` belongs to. */
function fieldName(html: string, at: number): string {
  const names = [
    ...html
      .slice(0, at + 200)
      .matchAll(/<(label|legend|span class="lbl")[^>]*>(?!<input)([^<]+)/g),
  ].filter((match) => match.index < at + 60);
  return names.at(-1)?.[2]?.trim() ?? "(unnamed)";
}

async function tooLong(get: PageGet): Promise<string[]> {
  const found: string[] = [];
  for (const path of PAGES) {
    const page = await get(path);
    assert.equal(page.status, 200, path);
    const html = page.html.replace(/<script\b[\s\S]*?<\/script>/g, "");
    for (const pattern of DESCRIPTIONS) {
      for (const match of html.matchAll(pattern)) {
        const name = `${path}, ${fieldName(html, match.index)}`;
        const filled = /^<span id="([^"]+)"><\/span>$/.exec(match[2]!)?.[1];
        const texts = filled ? FILLED[filled] : [visible(match[2]!)];
        assert.ok(texts, `${name}: nothing measures what fills #${filled}`);
        for (const text of texts) {
          if (text.length > LIMIT)
            found.push(`${name}: ${text.length} characters: ${text}`);
        }
      }
    }
  }
  return found;
}

test("no field description is over 160 characters", async () => {
  // The defaults build the description under "Who gets a review" from the
  // chosen template, and the server default names itself on the repository page.
  const configs: Record<string, unknown>[] = [
    {},
    { auth: "pat", ai: "openrouter", reviewPolicy: { rules: [] } },
    ...TEMPLATE_INFO.map((item) => ({
      reviewPolicy: item.name,
      reviewEvent: "auto-forks",
    })),
  ];
  // Without a license Account and Roles are not there and Audit is closed, so
  // every page is measured with the modules that open them.
  const signer = makeTestSigner();
  for (const config of configs) {
    await withDashboard(
      async (get, send) => {
        const now = Date.now();
        const license = await send("POST", "/api/license", {
          text: signer.sign({
            install_id: readInstallId(getAppDb()),
            modules: ["rbac", "audit"],
            issued_at: iso(now - DAY),
            not_before: iso(now - DAY),
            expires_at: iso(now + 30 * DAY),
          }),
        });
        assert.equal(license.status, 200, JSON.stringify(license.json));
        assert.doesNotMatch(
          (await get("/settings/audit")).html,
          /closed on this server/,
        );
        activateRepo("acme/widgets", 1);
        // The team page is measured too, with its two add dialogs.
        const team = await send("POST", "/api/teams", { name: "Core" });
        assert.equal(team.status, 201, JSON.stringify(team.json));
        assert.deepEqual(await tooLong(get), [], JSON.stringify(config));
      },
      config,
      { licenseKeys: signer.keys },
    );
  }
});

test("every docs link under a field leads to a section that is there", async () => {
  await withDashboard(async (get) => {
    activateRepo("acme/widgets", 1);
    const links = new Set<string>();
    // Without a license there is no team to open.
    for (const path of PAGES.filter((p) => p !== "/settings/teams/1"))
      for (const match of (await get(path)).html.matchAll(
        /<a href="https:\/\/co-maintainer\.com\/docs\/([a-z-]+\.html)#([^"]+)"[^>]*>Learn more</g,
      ))
        links.add(`${match[1]}#${match[2]}`);
    assert.ok(links.size > 0, "no Learn more link on any settings page");
    for (const link of links) {
      const [page, anchor] = link.split("#");
      const html = readFileSync(
        new URL(`../../../docs/docs/${page}`, import.meta.url),
        "utf8",
      );
      assert.ok(html.includes(`id="${anchor}"`), link);
    }
  });
});
