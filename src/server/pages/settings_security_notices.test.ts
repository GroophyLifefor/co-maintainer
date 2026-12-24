/** The "Security notices" box of the dashboard settings: a plain HTML form
 * from the admin's browser to Buttondown, with an address, a tag and nothing
 * else. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withDashboard } from "../../testing/dashboard_pages.ts";
import { SECURITY_NOTICES_SCRIPT } from "./security_notices.ts";

const ACTION =
  "https://buttondown.com/api/emails/embed-subscribe/co-maintainer";

function attributes(tag: string): Record<string, string> {
  return Object.fromEntries(
    [...tag.matchAll(/ ([a-z-]+)(?:="([^"]*)")?/g)].map((match) => [
      match[1]!,
      match[2] ?? "",
    ]),
  );
}

test("the settings pages render the security notices form and nothing else in it", async () => {
  await withDashboard(async (get) => {
    for (const path of ["/settings/server", "/settings"]) {
      const { html, headers } = await get(path);
      assert.equal(headers.get("referrer-policy"), "no-referrer", path);
      assert.ok(
        html.includes(
          "We send only security notices to this address. No other data leaves this server.",
        ),
      );
      const forms = html.match(
        /<form id="security-notices-form"[\s\S]*?<\/form>/g,
      );
      assert.equal(forms?.length, 1, path);
      const form = forms![0];
      const open = attributes(form.match(/^<form[^>]*>/)![0]);
      assert.equal(open.action, ACTION);
      assert.equal(open.method, "post");
      assert.equal(open.target, "_blank");
      assert.equal(open.rel, "noreferrer");

      const controls = [
        ...form.matchAll(/<(?:input|select|textarea|button)\b[^>]*>/g),
      ].map((match) => attributes(match[0]));
      const named = controls.filter((control) => "name" in control);
      assert.deepEqual(
        named.map((control) => [control.name, control.value ?? ""]),
        [
          ["tag", "security"],
          ["embed", "1"],
          ["email", ""],
        ],
      );
      const email = named.at(-1)!;
      assert.equal(email.type, "email");
      assert.ok("required" in email, "no check without JavaScript");
      assert.ok(html.includes(SECURITY_NOTICES_SCRIPT), path);
    }
  });
});

test("a settings page without the form keeps the default referrer policy", async () => {
  await withDashboard(async (get) => {
    const { headers } = await get("/settings/ai");
    assert.equal(headers.get("referrer-policy"), null);
  });
});

/** Runs the page's script against a stub form, then submits `value`. The stub
 * answers `checkValidity` the way a required email field does. */
function submit(value: string) {
  const listeners: Record<string, (event?: unknown) => void> = {};
  const marks = new Set<string>();
  const field = {
    value,
    checkValidity: () => /^[^\s@]+@[^\s@]+$/.test(field.value),
    setAttribute: (name: string) => marks.add(name),
    removeAttribute: (name: string) => marks.delete(name),
    focus: () => {},
    addEventListener: (event: string, handler: () => void) => {
      listeners[event] = handler;
    },
  };
  const err = { hidden: true };
  const form = {
    noValidate: false,
    addEventListener: (event: string, handler: () => void) => {
      listeners[event] = handler;
    },
  };
  const byId: Record<string, unknown> = {
    "security-notices-form": form,
    "security-email": field,
    "security-email-err": err,
  };
  new Function("document", SECURITY_NOTICES_SCRIPT)({
    getElementById: (id: string) => byId[id],
  });
  let prevented = false;
  listeners.submit!({
    preventDefault: () => {
      prevented = true;
    },
  });
  return { prevented, err, marks, field, listeners };
}

test("an empty or invalid address is not submitted and the reason shows under the field", () => {
  for (const value of ["", "not-an-address"]) {
    const result = submit(value);
    assert.equal(result.prevented, true, value);
    assert.equal(result.err.hidden, false, value);
    assert.ok(result.marks.has("aria-invalid"), value);
    result.listeners.input!();
    assert.equal(result.err.hidden, true, value);
    assert.ok(!result.marks.has("aria-invalid"), value);
  }
});

test("a valid address is left to the browser to submit and stays in the field", () => {
  const result = submit("admin@example.com");
  assert.equal(result.prevented, false);
  assert.equal(result.err.hidden, true);
  assert.equal(result.field.value, "admin@example.com");
});
