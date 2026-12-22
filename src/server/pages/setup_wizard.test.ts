/** `/setup` walks the checklist one step at a time, with Back, Next and the
 * progress at the top, and ends on a preview of a review comment. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withDashboard } from "../../testing/dashboard_pages.ts";
import { readConfig } from "../../config.ts";

test("the wizard opens on the first step not done and links Back and Next", async () => {
  await withDashboard(async (get) => {
    // A fresh install has gh access, so GitHub is done and AI comes first.
    const first = (await get("/setup")).html;
    assert.ok(first.includes(`data-step="ai"`), "not on the AI step");
    assert.ok(
      first.includes(
        `<button class="btn" type="button" disabled>Back</button>`,
      ),
    );
    assert.ok(
      first.includes(`href="/setup?step=github" rel="next">Skip for now</a>`),
    );
    assert.match(first, /<a href="\/setup\?step=github" class="done">/);
    assert.ok(first.includes("step 1 of 5"));

    const github = (await get("/setup?step=github")).html;
    assert.ok(github.includes(`href="/setup?step=ai" rel="prev">Back</a>`));
    assert.ok(
      github.includes(`rel="next">Next</a>`),
      "a done step does not say Next",
    );
    assert.ok(github.includes(">Done</span>"));

    const look = (await get("/setup?step=look")).html;
    assert.ok(look.includes(`<a class="btn pri" href="/">Finish</a>`));
    assert.match(
      look,
      /<input type="radio" name="blocking" value="model" checked/,
    );
    // Both blocking rules are in the page, with their own labels for the
    // same P1 finding.
    const finding = (mode: string) =>
      look.match(
        new RegExp(
          `<div class="f" data-when-blocking="${mode}">([\\s\\S]*?)</div>`,
        ),
      )?.[1] ?? "";
    assert.ok(finding("model").includes("Not blocking"));
    assert.ok(finding("severity").includes("Blocking"));
    assert.ok(!finding("severity").includes("Not blocking"));
    for (const diagram of ["mermaid", "plantuml", "plantuml-server"]) {
      assert.ok(look.includes(`data-when-diagram="${diagram}"`), diagram);
    }
  });
});

test("saving the blocking rule marks the look step done", async () => {
  await withDashboard(async (get, send) => {
    const saved = await send("PUT", "/api/settings", {
      reviewBlocking: "severity",
    });
    assert.equal(saved.status, 200);
    assert.equal(readConfig().reviewBlocking, "severity");
    const look = (await get("/setup?step=look")).html;
    assert.match(
      look,
      /<input type="radio" name="blocking" value="severity" checked/,
    );
    assert.match(
      look,
      /<a href="\/setup\?step=look" class="done" aria-current="step">/,
    );
    const bad = await send("PUT", "/api/settings", { reviewBlocking: "loud" });
    assert.equal(bad.status, 422);
  });
});
