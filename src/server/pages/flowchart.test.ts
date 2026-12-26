import assert from "node:assert/strict";
import test from "node:test";

import { flowchartSvg } from "./flowchart.ts";
import { markdown } from "./layout.ts";

const fence = (source: string, language = "mermaid") =>
  markdown(`\`\`\`${language}\n${source}\n\`\`\``);

const count = (html: string, part: string) => html.split(part).length - 1;

/** The middle of each drawn box, by its text. */
function centers(svg: string): Record<string, { x: number; y: number }> {
  const found = svg.matchAll(
    /<text class="fc-text"[^>]*><tspan x="([-\d.]+)" y="([-\d.]+)"[^>]*>([^<]*)</g,
  );
  return Object.fromEntries(
    [...found].map((m) => [m[3], { x: Number(m[1]), y: Number(m[2]) }]),
  );
}

test("a flowchart block of a finding is drawn", () => {
  const html = fence(
    "flowchart LR\n  A[Queued init rows] --> B[Load all rows]",
  );
  assert.match(html, /<svg role="img"/);
  assert.match(html, />Queued init rows<\/tspan>/);
  assert.match(html, />Load all rows<\/tspan>/);
  assert.doesNotMatch(html, /<pre>/);
});

test("the direction places the layers", () => {
  const at = (direction: string) =>
    centers(flowchartSvg(`graph ${direction}\n a --> b`)!);
  assert.ok(at("LR").a.x < at("LR").b.x);
  assert.ok(at("RL").a.x > at("RL").b.x);
  for (const direction of ["TD", "TB"]) {
    assert.ok(at(direction).a.y < at(direction).b.y);
    assert.equal(at(direction).a.x, at(direction).b.x);
  }
});

test("a node sits one layer after its deepest parent", () => {
  const at = centers(flowchartSvg("flowchart LR\n a --> b --> c\n a --> c")!);
  assert.ok(at.a.x < at.b.x && at.b.x < at.c.x);
  const siblings = centers(flowchartSvg("flowchart LR\n a --> b\n a --> c")!);
  assert.equal(siblings.b.x, siblings.c.x);
  assert.notEqual(siblings.b.y, siblings.c.y);
});

test("every node shape and edge kind, with labels and comments", () => {
  const drawn = flowchartSvg(
    [
      "%% a comment before the header",
      "flowchart TD",
      "  a[box] -->|yes| b(round)",
      "  %% another",
      '  b --- c{"is it (here)?"}',
      "  c -.->|maybe| d((dot))",
      "  d ==> e",
      "  a -- no --> e",
    ].join("\n"),
  )!;
  assert.equal(count(drawn, 'class="fc-node"'), 5);
  assert.equal(count(drawn, "<polyline"), 5);
  // `---` has no arrow head.
  assert.equal(count(drawn, 'class="fc-head"'), 4);
  assert.equal(count(drawn, "fc-dotted"), 1);
  assert.equal(count(drawn, "fc-thick"), 1);
  assert.equal(count(drawn, "<circle"), 1);
  assert.match(drawn, />is it \(here\)\?</);
  for (const label of ["yes", "no", "maybe"]) {
    assert.match(drawn, new RegExp(`>${label}</tspan>`));
  }
});

test("a cycle and a node that points to itself are drawn", () => {
  const svg = flowchartSvg("graph LR\n a --> b --> a\n b -->|again| b")!;
  assert.equal(count(svg, "<polyline"), 3);
  const at = centers(svg);
  assert.ok(at.a.x < at.b.x);
  assert.doesNotMatch(svg, /NaN|Infinity|undefined/);
});

test("text of a chart goes in escaped", () => {
  const html = fence(
    'flowchart LR\n a["<img src=x onerror=1>"] -->|"<b>"| b["a & b"]',
  );
  assert.doesNotMatch(html, /<img|<b>/);
  assert.match(html, /&lt;img/);
  assert.match(html, /a &amp; b/);
});

test("what cannot be drawn stays a code block", () => {
  const kept = [
    "sequenceDiagram\n a->>b: hi",
    "flowchart\n a --> b",
    "flowchart BT\n a --> b",
    "flowchart LR",
    "flowchart LR\n subgraph one\n a --> b\n end",
    "flowchart LR\n a --> b\n classDef red fill:#f00",
    "flowchart LR\n a --> b\n style a fill:#f00",
    'flowchart LR\n a --> b\n click a "https://example.com"',
    "flowchart LR\n a --> b & c",
    "flowchart LR\n a --x b",
    "flowchart LR\n a == worded ==> b",
    "flowchart LR\n a[(database)] --> b",
    "flowchart LR\n a[open --> b",
    "flowchart LR\n a -->",
    `flowchart LR\n ${Array.from({ length: 61 }, (_, i) => `n${i}`).join(" --> ")}`,
  ];
  for (const source of kept) {
    const html = fence(source);
    assert.match(html, /<pre><code>/, source);
    assert.doesNotMatch(html, /<svg/, source);
  }
});

test("sixty nodes are drawn, and only a mermaid block is", () => {
  const sixty = Array.from({ length: 60 }, (_, i) => `n${i}`).join(" --> ");
  assert.match(fence(`flowchart LR\n ${sixty}`), /<svg/);
  const edges = (n: number) => `flowchart LR\n a${" --> a".repeat(n)}`;
  assert.match(fence(edges(200)), /<svg/);
  assert.match(fence(edges(201)), /<pre><code>/);
  assert.match(fence("flowchart LR\n a --> b", "text"), /<pre><code>/);
  assert.match(fence("flowchart LR\n a --> b", ""), /<pre><code>/);
});

test("a long source or a long text stays a code block", () => {
  const chart = "flowchart LR\n a --> b";
  const long = (n: number) => "x".repeat(n);
  assert.match(
    fence(`flowchart LR\n a[${long(200)}] -->|${long(200)}| b`),
    /<svg/,
  );
  for (const source of [
    `${chart}\n %% ${long(20_000)}`,
    `flowchart LR\n a[${long(201)}] --> b`,
    `flowchart LR\n a -->|${long(201)}| b`,
    `flowchart LR\n a -- ${long(201)} --> b`,
    `flowchart LR\n ${long(201)} --> b`,
  ]) {
    assert.match(fence(source), /<pre><code>/, source.slice(0, 40));
  }
});
