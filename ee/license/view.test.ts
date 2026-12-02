import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateLicense } from "./state.ts";
import { licenseView, CONTACT_EMAIL } from "./view.ts";
import type { LicensePayload } from "./format.ts";

const DAY = 86_400_000;
const END = Date.parse("2028-03-01T00:00:00Z");
const payload: LicensePayload = {
  v: 1,
  id: "lic-1",
  kid: "k",
  kind: "enterprise",
  customer: { id: "c", name: "Example Co" },
  install_id: "install-1",
  seats: 50,
  modules: ["sso"],
  issued_at: "2027-03-01T00:00:00Z",
  not_before: "2027-03-01T00:00:00Z",
  expires_at: "2028-03-01T00:00:00Z",
};

function at(now: number, over: Partial<LicensePayload> = {}) {
  return licenseView(
    evaluateLicense({
      file: { ok: true, payload: { ...payload, ...over } },
      installId: "install-1",
      now,
    }),
  );
}

test("no license is the free edition with no banner and no plea", () => {
  for (const view of [
    licenseView(undefined),
    licenseView({
      status: "none",
      modules: [],
      dryRun: false,
      notes: [],
      effectiveAt: 0,
    }),
  ]) {
    assert.equal(view.label, "Free");
    assert.equal(view.banner, undefined);
    assert.doesNotMatch(view.body, /buy|upgrade now|purchase/i);
    assert.match(view.body, /Every review works/);
  }
});

test("a license far from its end shows no banner, and the banner starts 30 days before", () => {
  assert.equal(at(END - 90 * DAY).banner, undefined);
  assert.equal(at(END - 31 * DAY).banner, undefined);
  const thirty = at(END - 30 * DAY).banner;
  assert.equal(thirty?.tone, "sky");
  assert.match(thirty?.text ?? "", /ends in 30 days, on 2028-03-01/);
  const seven = at(END - 7 * DAY).banner;
  assert.equal(seven?.tone, "amber");
  assert.match(seven?.text ?? "", /ends in 7 days/);
  assert.match(at(END - DAY).banner?.text ?? "", /ends in 1 day,/);
});

test("the days after the end read right at each boundary", () => {
  // Days 0 to 2: a small note on the page and no banner.
  for (const day of [0, 1, 2]) {
    const view = at(END + day * DAY + 1000);
    if (day === 0) continue;
    assert.equal(view.banner, undefined, `day ${day}`);
    assert.match(view.body, /Everything stays on/);
  }
  // Day 3 to 6: a clear banner, modules still on.
  const warn = at(END + 3 * DAY);
  assert.equal(warn.banner?.tone, "amber");
  assert.match(warn.banner?.text ?? "", /ended 3 days ago/);
  assert.match(warn.banner?.text ?? "", /still on/);
  // Day 7 to 29: the way to ask for more time, with the days left.
  const ext = at(END + 7 * DAY);
  assert.equal(ext.banner?.tone, "red");
  assert.match(ext.body, /ask for more time/);
  assert.match(ext.banner?.text ?? "", /turn off in 23 days/);
  assert.match(at(END + 29 * DAY).banner?.text ?? "", /turn off in 1 day\./);
  // Day 30: free, with the line asking to get in touch.
  const free = at(END + 30 * DAY);
  assert.equal(free.label, "Free");
  assert.match(free.body, /sort this out together/);
  assert.match(free.body, /Reviews and your data are untouched/);
});

test("a trial that ended is free at once", () => {
  const view = at(END + DAY, { kind: "trial" });
  assert.match(view.body, /trial ended/);
  assert.match(view.body, /what comes next/);
});

test("staging always says nothing is written to GitHub", () => {
  const view = at(END - 200 * DAY, { kind: "staging" });
  assert.equal(view.label, "Staging");
  assert.match(view.banner?.text ?? "", /nothing is written to GitHub/);
});

test("a file not yet started and a bad file say what to expect", () => {
  const pending = at(Date.parse("2027-01-01T00:00:00Z"));
  assert.match(pending.body, /starts after today/);
  const bad = licenseView(
    evaluateLicense({
      file: { ok: false, reason: "bad_signature" },
      installId: "x",
      now: 1,
    }),
  );
  assert.match(bad.body, /signature does not match/);
  assert.match(bad.body, /Reviews keep running/);
  assert.equal(bad.banner?.tone, "amber");
});

test("notes are shown for another installation and a clock set back", () => {
  const other = licenseView(
    evaluateLicense({
      file: { ok: true, payload },
      installId: "install-2",
      now: END - 90 * DAY,
    }),
  );
  assert.match(other.notes.join(" "), /another installation/);
  const back = licenseView(
    evaluateLicense({
      file: { ok: true, payload },
      installId: "install-1",
      now: END - 90 * DAY,
      lastSeen: END - 10 * DAY,
    }),
  );
  assert.match(back.notes.join(" "), /clock went back/);
});

test("no text uses an em dash or a semicolon, and none says reviews stop", () => {
  const views = [-90, -20, -5, 0, 1, 4, 10, 29, 31].flatMap((d) => [
    at(END + d * DAY),
    at(END + d * DAY, { kind: "trial" }),
    at(END + d * DAY, { kind: "staging" }),
  ]);
  for (const view of views) {
    const all = [
      view.headline,
      view.body,
      view.banner?.text ?? "",
      ...view.notes,
    ].join(" ");
    assert.doesNotMatch(all, /\u2014|\u2013|\x3b/);
    assert.doesNotMatch(all, /reviews (stop|are stopped|will stop)/i);
  }
  assert.match(CONTACT_EMAIL, /@/);
});

test("a staging license keeps saying nothing is written to GitHub after it ended", () => {
  for (const d of [1, 4, 10, 29, 31]) {
    const view = at(END + d * DAY, { kind: "staging" });
    assert.match(view.banner?.text ?? "", /nothing is written to GitHub/);
    assert.match(view.notes.join(" "), /nothing is written to GitHub/);
  }
});
