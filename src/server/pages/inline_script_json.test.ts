/** JSON that a dashboard page puts inside a `<script>` element cannot close
 * the element or break a line of the script, and reads back unchanged. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript-5";
import { renderRepoSettings } from "./repo_settings.ts";
import type { RepoRow } from "../../store/rows.ts";
import { isolateTestFile } from "../../testing/locations.ts";

isolateTestFile();

/** Characters that must reach an inline script only as `\u` escapes. */
const UNSAFE = ["<", ">", "&", "\u2028", "\u2029"];

const CLOSING = "</script><script>alert(1)</script>";
const MIXED = 'a<b>c&d\u2028e\u2029f <!--<script> "quoted" \\u003c \\';

function row(fullName: string): RepoRow {
  return {
    full_name: fullName,
    installation_id: 7,
    active: 1,
    auto_review: 1,
    review_scope: "whole-pr",
    skip_drafts: 1,
    skip_bots: 1,
    knowledge_built_at: null,
    knowledge_base_sha: null,
    settings: "{}",
    created_at: "2026-01-01T00:00:00.000Z",
    use_codegraph: 0,
    review_policy_json: null,
  };
}

/** The literal the page script assigns to `name`. Split on `\n` only, so a raw
 * U+2028 stays part of the line it was written into. */
function inlineLiteral(html: string, name: string): string {
  const start = `var ${name} = `;
  const line = html.split("\n").find((part) => part.startsWith(start));
  assert.ok(line, `the page script has no "${start}" line`);
  assert.ok(/;$/.test(line), `the "${start}" line is cut short: ${line}`);
  return line.slice(start.length, -1);
}

function assertSafe(literal: string, name: string): void {
  for (const char of UNSAFE) {
    const code = char.charCodeAt(0).toString(16).padStart(4, "0");
    assert.ok(
      !literal.includes(char),
      `the inline value of ${name} holds a raw U+${code}`,
    );
  }
}

for (const [label, value] of [
  ["a closing script tag", CLOSING],
  ["<, >, &, U+2028 and U+2029", MIXED],
] as const) {
  test(`the repository name with ${label} is escaped and reads back`, async () => {
    const name = `acme/${value}`;
    const html = await renderRepoSettings("alice", row(name), {}).text();
    const literal = inlineLiteral(html, "repo");

    assertSafe(literal, "repo");
    assert.equal(JSON.parse(literal), name);
  });

  test(`a saved schedule with ${label} is escaped and reads back`, async () => {
    const html = await renderRepoSettings("alice", row("acme/widgets"), {
      remakeCron: value,
      remakeCronDraft: value,
    }).text();
    const literal = inlineLiteral(html, "S");

    assertSafe(literal, "S");
    const settings = JSON.parse(literal) as {
      cron: string;
      cronDraft: string;
    };
    assert.equal(settings.cron, value);
    assert.equal(settings.cronDraft, value);
  });
}

function isStringify(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.expression.getText() === "JSON" &&
    node.expression.name.text === "stringify"
  );
}

function containsStringify(node: ts.Node): boolean {
  // A nested template is judged by its own position.
  if (ts.isTemplateExpression(node)) return false;
  if (isStringify(node)) return true;
  return ts.forEachChild(node, containsStringify) ?? false;
}

/** A template held in a constant named like a script is placed in a `<script>`
 * element later. */
function inScriptConstant(node: ts.Node): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isVariableDeclaration(at)) {
      return /script/i.test(at.name.getText());
    }
  }
  return false;
}

test("no page puts JSON.stringify output into a script element itself", () => {
  const folder = new URL("./", import.meta.url);
  const found: string[] = [];

  for (const file of readdirSync(folder)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, folder), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      if (ts.isTemplateExpression(node)) {
        const script = inScriptConstant(node);
        let before = node.head.text;
        for (const span of node.templateSpans) {
          const inElement =
            before.lastIndexOf("<script") > before.lastIndexOf("</script>");
          if ((script || inElement) && containsStringify(span.expression)) {
            const at = source.getLineAndCharacterOfPosition(
              span.expression.getStart(),
            );
            found.push(`${file}:${at.line + 1}`);
          }
          before += span.literal.text;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  assert.deepEqual(found, []);
});
