/** The review event and default policy selects: short labels that fit a
 * phone, the same label for the same choice on the repository and server
 * pages, the old values, and a hint that links to what every choice does. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withDashboard } from "../../testing/dashboard_pages.ts";
import { activateRepo } from "../../store/repos.ts";
import { REVIEW_EVENTS } from "./settings_ui.ts";

/** Each option of a select, as [value, label], and the hint under it. */
function select(
  html: string,
  id: string,
): { options: string[][]; hint: string } {
  const start = html.indexOf(`<select class="inp" id="${id}"`);
  assert.ok(start >= 0, `no select #${id}`);
  const body = html.slice(start, html.indexOf("</select>", start));
  const options = [
    ...body.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g),
  ].map((m) => [m[1]!, m[2]!]);
  const after = html.slice(html.indexOf("</select>", start));
  const hint = /<p class="hint">([\s\S]*?)<\/p>/.exec(after)?.[1] ?? "";
  return { options, hint };
}

test("review event selects keep their values and read the same on every page", async () => {
  await withDashboard(
    async (get) => {
      activateRepo("acme/widgets", 1);
      const repo = select(
        (await get("/repos/acme/widgets/settings")).html,
        "review-event",
      );
      assert.deepEqual(repo.options, [
        ["", "Server default"],
        ["auto", "Approve or request changes"],
        ["auto-forks", "Approve or request, forks too"],
        ["comment", "Comment only"],
      ]);
      assert.match(repo.hint, /now Comment only\./);
      for (const page of ["/settings", "/settings/defaults"]) {
        const html = (await get(page)).html;
        const event = select(html, "def-review-event");
        assert.deepEqual(event.options, repo.options.slice(1), page);
        const policy = select(html, "def-policy");
        assert.deepEqual(policy.options[0], ["", "Simple switches"], page);
        assert.match(
          policy.hint,
          /Simple switches review everyone except drafts and bots\./,
        );
        for (const hint of [event.hint, repo.hint])
          assert.match(
            hint,
            /href="https:\/\/co-maintainer\.com\/docs\/review-policy\.html#how-the-review-is-posted"[^>]*>Learn more</,
          );
      }
    },
    { reviewEvent: "comment" },
  );
});

test("every review event label is short enough for a phone", () => {
  // 30 characters of the panel's 14 px font is under 200 px, and the narrowest select has about 250.
  for (const item of REVIEW_EVENTS)
    assert.ok(item.label.length <= 30, item.label);
});
