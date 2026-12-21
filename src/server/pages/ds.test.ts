import { test } from "node:test";
import assert from "node:assert/strict";
import { dsHead } from "./ds.ts";

test("a pre-escaped lead sits inside one paragraph that carries the lead class", () => {
  const html = dsHead({ title: "T", leadHtml: `Reviewed <time>now</time>` });
  assert.ok(html.includes(`<p class="lead">Reviewed <time>now</time></p>`));
  assert.ok(!html.includes("<p><p"));
});

test("a plain lead is escaped inside the lead paragraph", () => {
  const html = dsHead({ title: "T", lead: "a < b" });
  assert.ok(html.includes(`<p class="lead">a &lt; b</p>`));
});
