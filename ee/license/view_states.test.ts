/** The whole view of every license state, so a change to how the views are
 * built cannot move a text, a tone, a level or a key. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { licenseView } from "./view.ts";
import type { LicenseState, LicenseStatus } from "./state.ts";

const DAY = 86_400_000;
const END = Date.parse("2028-03-01T00:00:00Z");
const MAIL = "cos@co-maintainer.com";
const STAGING =
  "Staging license. Reviews are made and shown here, but nothing is written to GitHub.";

function state(
  status: LicenseStatus,
  over: Partial<LicenseState> = {},
): LicenseState {
  return {
    status,
    modules: [],
    dryRun: false,
    notes: [],
    effectiveAt: END,
    ...over,
  };
}

const named = { customer: "Example Co", expiresAt: END };

const NONE = {
  tone: "neutral",
  label: "Free",
  headline: "FOSS",
  body: "This server runs FOSS. Every review works as usual. A license file for an enterprise installation can be loaded below.",
  notes: [],
};

test("no state, no license and an unknown status are the FOSS view", () => {
  assert.deepStrictEqual(licenseView(undefined), NONE);
  assert.deepStrictEqual(licenseView(state("none", named)), NONE);
  assert.deepStrictEqual(licenseView(state("other" as LicenseStatus)), NONE);
});

test("an invalid file names its reason, also one it does not know", () => {
  const view = (why: string) => ({
    tone: "amber",
    label: "Not usable",
    headline: "The license file cannot be used",
    body: `The file was not accepted because ${why}. Enterprise modules are off. Reviews keep running. Load a new file below, or write to ${MAIL}.`,
    banner: {
      tone: "amber",
      text: "The license file cannot be used, so enterprise modules are off. Reviews are not affected. Details are under Settings, License.",
    },
    notes: [],
  });
  for (const [invalidReason, why] of [
    ["malformed", "it is not a license file"],
    ["unknown_version", "it was made for a newer version, please upgrade"],
    ["unknown_key", "it was signed with a key this version does not know"],
    ["bad_signature", "its signature does not match"],
    ["bad_payload", "its contents are not complete"],
    ["something_else", "it could not be verified"],
    [undefined, "it could not be verified"],
  ]) {
    assert.deepStrictEqual(
      licenseView(state("invalid", { invalidReason })),
      view(why as string),
    );
  }
});

test("a pending license, with and without a customer", () => {
  const view = (who: string) => ({
    tone: "sky",
    label: "Not started",
    headline: "The license starts later",
    body: `This license${who} is valid but starts after today. Enterprise modules stay off until it starts. Reviews are not affected.`,
    notes: [],
  });
  assert.deepStrictEqual(
    licenseView(state("pending", named)),
    view(" for Example Co"),
  );
  assert.deepStrictEqual(licenseView(state("pending")), view(""));
});

test("an active license, far from its end, near it and without one", () => {
  const view = (body: string, banner?: object, kind = "Enterprise") => ({
    tone: "emerald",
    label: kind,
    headline: `${kind} license for Example Co`,
    body,
    banner,
    notes: [],
  });
  const active = (daysLeft: number, over: Partial<LicenseState> = {}) =>
    licenseView(
      state("active", {
        ...named,
        effectiveAt: END - daysLeft * DAY,
        ...over,
      }),
    );
  const until = "Valid until 2028-03-01.";
  const renew = (n: string) =>
    `Your license ends in ${n}, on 2028-03-01. Write to ${MAIL} to renew.`;
  assert.deepStrictEqual(active(31), view(until, undefined));
  assert.deepStrictEqual(
    active(31, { seats: 50 }),
    view(`${until} Seats: 50.`, undefined),
  );
  assert.deepStrictEqual(
    active(30),
    view(until, { tone: "sky", text: renew("30 days") }),
  );
  assert.deepStrictEqual(
    active(7),
    view(until, { tone: "amber", text: renew("7 days") }),
  );
  assert.deepStrictEqual(
    active(1),
    view(until, { tone: "amber", text: renew("1 day") }),
  );
  assert.deepStrictEqual(
    active(-1),
    view(until, { tone: "amber", text: renew("0 days") }),
  );
  assert.deepStrictEqual(
    active(5, { kind: "trial" }),
    view(
      until,
      {
        tone: "amber",
        text: `Your trial ends in 5 days, on 2028-03-01. Write to ${MAIL} to talk about what comes next.`,
      },
      "Trial",
    ),
  );
  assert.deepStrictEqual(
    active(5, { kind: "staging", seats: 2 }),
    view(
      `${until} Seats: 2. Reviews are made and shown here, but nothing is written to GitHub.`,
      { tone: "sky", text: STAGING },
      "Staging",
    ),
  );
  assert.deepStrictEqual(
    active(5, { expiresAt: undefined }),
    view("Valid until .", undefined),
  );
});

test("every state after the end, with its notes", () => {
  const notes = [
    "The server clock went back. License time keeps its latest value, so the end date does not move back with it.",
  ];
  const after = (
    status: LicenseStatus,
    daysPastEnd: number,
    over: Partial<LicenseState> = {},
  ) =>
    licenseView(
      state(status, {
        ...named,
        daysPastEnd,
        notes: ["clock_went_back"],
        ...over,
      }),
    );
  assert.deepStrictEqual(after("expired-grace", 1), {
    tone: "amber",
    label: "Ended",
    headline: "The license ended recently",
    body: "The license for Example Co ended on 2028-03-01. Everything stays on while we sort out the renewal.",
    notes,
  });
  const warn = `ended 3 days ago, on 2028-03-01. Enterprise modules are still on. Please write to ${MAIL} to renew.`;
  assert.deepStrictEqual(after("expired-warn", 3), {
    tone: "amber",
    label: "Ended",
    headline: "The license ended",
    body: `The license for Example Co ${warn}`,
    banner: {
      tone: "amber",
      text: `The license ended 3 days ago. Enterprise modules are still on. Please write to ${MAIL} to renew.`,
    },
    notes,
  });
  for (const [past, left] of [
    [29, "1 day"],
    [31, "0 days"],
  ] as const) {
    assert.deepStrictEqual(after("extension", past), {
      tone: "red",
      label: "Ended",
      headline: "The license ended and needs attention",
      body: `The license for Example Co ended ${past} days ago, on 2028-03-01. Enterprise modules stay on for ${left} more. If something is in the way, ask for more time with the link in your payment email, or write to ${MAIL}. We will find a way together.`,
      banner: {
        tone: "red",
        text: `The license ended ${past} days ago. Enterprise modules turn off in ${left}. Ask for more time with the link in your payment email, or write to ${MAIL}.`,
      },
      notes,
    });
  }
  const free = (body: string) => ({
    tone: "amber",
    label: "Free",
    headline: "Back on FOSS",
    body,
    banner: {
      tone: "amber",
      text: `Enterprise modules are off because the license ended. Reviews are not affected. Please write to ${MAIL}.`,
    },
    notes,
  });
  assert.deepStrictEqual(
    after("free", 31),
    free(
      `The license for Example Co ended on 2028-03-01 and enterprise modules are off. Reviews and your data are untouched. Please get in touch at ${MAIL}, and we will sort this out together.`,
    ),
  );
  assert.deepStrictEqual(
    after("free", 1, { kind: "trial" }),
    free(
      `The trial ended on 2028-03-01, so enterprise modules are off. Reviews and your data are untouched. Please write to ${MAIL} to talk about what comes next.`,
    ),
  );
});
