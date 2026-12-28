import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const src = dirname(fileURLToPath(import.meta.url));

/** The cycles src still has, each as its files in order. An entry is deleted
 * with the change that breaks its cycle. Do not add one: break the cycle. */
const ALLOWED: string[][] = [
  // The AI providers: the provider registry imports each client, and the
  // clients and the ChatGPT sign-in import the registry's side back.
  [
    "ai/anthropic.ts",
    "ai/oauth/registry.ts",
    "ai/oauth/sign-in-with-chatgpt.ts",
    "ai/openai.ts",
    "ai/openai_compatible.ts",
    "ai/openrouter.ts",
    "ai/provider.ts",
  ],
  // The review services: review, its webhook and push triggers, the comment
  // commands and the finding actions call each other.
  [
    "services/finding_actions.ts",
    "services/push_review.ts",
    "services/review.ts",
    "services/skip_commands.ts",
    "services/watch_comments.ts",
    "services/webhook.ts",
  ],
];

/** The relative specifiers `text` imports or re-exports at run time. */
function valueImports(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) specifier = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      if (specifier.text.startsWith(".")) found.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("a.ts", text, ts.ScriptTarget.Latest));
  return found;
}

/** The groups of files that import each other, directly or through others
 * (strongly connected components), and files that import themselves. */
function cycles(graph: Map<string, string[]>): string[][] {
  const order = new Map<string, number>();
  const stack: string[] = [];
  const found: string[][] = [];
  const walk = (file: string): number => {
    const index = order.size;
    order.set(file, index);
    stack.push(file);
    let low = index;
    for (const next of graph.get(file) ?? []) {
      const seen = order.get(next);
      if (seen === undefined) low = Math.min(low, walk(next));
      else if (stack.includes(next)) low = Math.min(low, seen);
    }
    if (low === index) {
      const group = stack.splice(stack.indexOf(file));
      if (group.length > 1 || graph.get(file)?.includes(file)) {
        found.push(group.sort());
      }
    }
    return low;
  };
  for (const file of graph.keys()) if (!order.has(file)) walk(file);
  return found;
}

/** What is wrong between the cycles that exist and the ones allowed. */
function problems(found: string[][], allowed: string[][]): string[] {
  const key = (group: string[]) => group.join(", ");
  const existing = new Set(found.map(key));
  const listed = new Set(allowed.map(key));
  return [
    ...[...existing]
      .filter((group) => !listed.has(group))
      .map((group) => `new import cycle: ${group}`),
    ...[...listed]
      .filter((group) => !existing.has(group))
      .map(
        (group) =>
          `this allowed cycle no longer exists, remove its entry from ALLOWED (if only some files left it, shorten it): ${group}`,
      ),
  ];
}

test("type imports are not edges, value imports are", () => {
  const text = [
    'import type { A } from "./type_import.ts"',
    'export type { B } from "./type_export.ts"',
    'type C = import("./type_query.ts").C',
    '// import "./comment.ts"',
    'const d = "import \\"./string.ts\\""',
    'import { e } from "./named.ts"',
    'import { type F, g } from "./mixed.ts"',
    'export * from "./star.ts"',
    'import "./side_effect.ts"',
    'const h = await import("./dynamic.ts")',
    'import { i } from "node:fs"',
  ].join("\n");
  assert.deepEqual(valueImports(text), [
    "./named.ts",
    "./mixed.ts",
    "./star.ts",
    "./side_effect.ts",
    "./dynamic.ts",
  ]);
});

test("the check finds new cycles and allowed ones that are gone", () => {
  const graph = new Map([
    ["a", ["b"]],
    ["b", ["c"]],
    ["c", ["a", "d"]],
    ["d", []],
    ["e", ["e"]],
  ]);
  assert.deepEqual(cycles(graph), [["a", "b", "c"], ["e"]]);
  assert.deepEqual(problems(cycles(graph), [["a", "b", "c"], ["e"]]), []);
  assert.match(
    problems(cycles(graph), [["e"]]).join(),
    /^new import cycle: a, b, c$/,
  );
  assert.match(
    problems([], [["e"]]).join(),
    /no longer exists, remove its entry.*: e$/,
  );
});

test("src has no import cycle outside the allowed ones", () => {
  const graph = new Map<string, string[]>();
  for (const entry of readdirSync(src, { recursive: true })) {
    const file = String(entry).split(sep).join("/");
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const text = readFileSync(join(src, file), "utf8");
    const targets = valueImports(text).map((specifier) =>
      posix.join(posix.dirname(file), specifier),
    );
    for (const target of targets) {
      assert.ok(
        existsSync(join(src, target)),
        `${relative(dirname(src), join(src, file))} imports a missing ${target}`,
      );
    }
    graph.set(file, targets);
  }
  const found = problems(cycles(graph), ALLOWED);
  assert.deepEqual(found, [], found.join("\n"));
});
