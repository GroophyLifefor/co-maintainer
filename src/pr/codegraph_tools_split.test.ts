import { strict as assert } from "node:assert";
import { test } from "node:test";
import { codegraphTools } from "./codegraph_tools.ts";

// Pins what the seven tools offer the model and send to codegraph: the list,
// its order, every schema, and each answer with the command behind it.

const SCHEMAS = [
  {
    name: "codegraph-query",
    tool: {
      type: "function",
      function: {
        name: "codegraph-query",
        description:
          "Search for symbols (functions, classes, types, etc.) by name across the indexed repository.",
        parameters: {
          type: "object",
          properties: {
            search: {
              type: "string",
              description: "The symbol name or search term.",
            },
            kind: {
              type: "string",
              description: "Restrict to a node kind, e.g. function, class.",
            },
            limit: {
              type: "number",
              description: "Maximum results (default 10).",
            },
          },
          required: ["search"],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: "codegraph-node",
    tool: {
      type: "function",
      function: {
        name: "codegraph-node",
        description:
          "One symbol's source plus its caller/callee trail, given its name. Or, with `file` set instead, that file's own symbol map and dependents.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "A symbol name to look up." },
            file: {
              type: "string",
              description:
                "A file path. Reads the file's symbol map instead of a single symbol.",
            },
            symbolsOnly: {
              type: "boolean",
              description:
                "With `file`: return only the symbol map, not source text.",
            },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: "codegraph-explore",
    tool: {
      type: "function",
      function: {
        name: "codegraph-explore",
        description:
          "Explore an area of the codebase by a natural-language query: relevant symbols' source and call paths in one shot.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "What to explore, in plain words.",
            },
            maxFiles: {
              type: "number",
              description: "Maximum number of files to include source from.",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: "codegraph-callers",
    tool: {
      type: "function",
      function: {
        name: "codegraph-callers",
        description:
          "Find every function or method that calls a specific symbol.",
        parameters: {
          type: "object",
          properties: {
            symbol: { type: "string" },
            limit: {
              type: "number",
              description: "Maximum results (default 20).",
            },
          },
          required: ["symbol"],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: "codegraph-callees",
    tool: {
      type: "function",
      function: {
        name: "codegraph-callees",
        description:
          "Find every function or method that a specific symbol calls.",
        parameters: {
          type: "object",
          properties: {
            symbol: { type: "string" },
            limit: {
              type: "number",
              description: "Maximum results (default 20).",
            },
          },
          required: ["symbol"],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: "codegraph-impact",
    tool: {
      type: "function",
      function: {
        name: "codegraph-impact",
        description:
          "Analyze what else in the codebase is affected by changing a specific symbol, meaning its blast radius.",
        parameters: {
          type: "object",
          properties: {
            symbol: { type: "string" },
            depth: {
              type: "number",
              description: "Traversal depth (default 2).",
            },
          },
          required: ["symbol"],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: "codegraph-affected",
    tool: {
      type: "function",
      function: {
        name: "codegraph-affected",
        description:
          "Find test files affected by one or more changed source files. This is the direct way to check whether a change is covered by any test, instead of guessing from the diff.",
        parameters: {
          type: "object",
          properties: {
            files: {
              type: "array",
              items: { type: "string" },
              description:
                "Changed file paths, exactly as shown in this pull request.",
            },
            depth: {
              type: "number",
              description: "Max dependency traversal depth (default 5).",
            },
          },
          required: ["files"],
          additionalProperties: false,
        },
      },
    },
  },
];

/** Tool, arguments, answer, runner calls. */
const ROWS: [string, Record<string, unknown>, string, unknown[]][] = [
  ["codegraph-query", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-query",
    { search: "a|b" },
    "Tool error: search must not contain shell metacharacters",
    [],
  ],
  ["codegraph-query", {}, "codegraph-query requires 'search'.", []],
  [
    "codegraph-query",
    { search: "  " },
    "codegraph-query requires 'search'.",
    [],
  ],
  [
    "codegraph-query",
    { search: "-x" },
    "Tool error: search must not start with '-'",
    [],
  ],
  [
    "codegraph-query",
    { search: "a", kind: "-k" },
    "Tool error: kind must not start with '-'",
    [],
  ],
  [
    "codegraph-query",
    { search: " a " },
    "ok",
    [["bin", ["query", "a"], "/wt"]],
  ],
  [
    "codegraph-query",
    { search: "a", kind: "class", limit: 3 },
    "ok",
    [["bin", ["query", "a", "-k", "class", "-l", "3"], "/wt"]],
  ],
  [
    "codegraph-query",
    { search: "a", limit: 0 },
    "ok",
    [["bin", ["query", "a"], "/wt"]],
  ],
  ["codegraph-node", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-node",
    { name: "a&b" },
    "Tool error: name must not contain shell metacharacters",
    [],
  ],
  ["codegraph-node", {}, "codegraph-node requires 'name' or 'file'.", []],
  [
    "codegraph-node",
    { name: "../x" },
    "Tool error: file must stay inside the repository",
    [],
  ],
  [
    "codegraph-node",
    { file: "/etc/passwd" },
    "Tool error: file must stay inside the repository",
    [],
  ],
  [
    "codegraph-node",
    { name: "A", file: "-f" },
    "Tool error: file must not start with '-'",
    [],
  ],
  [
    "codegraph-node",
    { name: "A", file: "src/a.ts", symbolsOnly: true },
    "ok",
    [["bin", ["node", "A", "-f", "src/a.ts", "--symbols-only"], "/wt"]],
  ],
  ["codegraph-explore", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-explore",
    { query: "a>b" },
    "Tool error: query must not contain shell metacharacters",
    [],
  ],
  ["codegraph-explore", {}, "codegraph-explore requires 'query'.", []],
  [
    "codegraph-explore",
    { query: "-x" },
    "Tool error: query must not start with '-'",
    [],
  ],
  [
    "codegraph-explore",
    { query: "a -x" },
    "Tool error: query must not start with '-'",
    [],
  ],
  [
    "codegraph-explore",
    { query: " a  b ", maxFiles: 2 },
    "ok",
    [["bin", ["explore", "a", "b", "--max-files", "2"], "/wt"]],
  ],
  [
    "codegraph-explore",
    { query: "a" },
    "ok",
    [["bin", ["explore", "a"], "/wt"]],
  ],
  ["codegraph-callers", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-callers",
    { symbol: "a%b" },
    "Tool error: symbol must not contain shell metacharacters",
    [],
  ],
  ["codegraph-callers", {}, "codegraph-callers requires 'symbol'.", []],
  [
    "codegraph-callers",
    { symbol: "-x" },
    "Tool error: symbol must not start with '-'",
    [],
  ],
  [
    "codegraph-callers",
    { symbol: "f", limit: 2 },
    "ok",
    [["bin", ["callers", "f", "-l", "2"], "/wt"]],
  ],
  [
    "codegraph-callers",
    { symbol: "f" },
    "ok",
    [["bin", ["callers", "f"], "/wt"]],
  ],
  ["codegraph-callees", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-callees",
    { symbol: "a^b" },
    "Tool error: symbol must not contain shell metacharacters",
    [],
  ],
  ["codegraph-callees", {}, "codegraph-callees requires 'symbol'.", []],
  [
    "codegraph-callees",
    { symbol: "-x" },
    "Tool error: symbol must not start with '-'",
    [],
  ],
  [
    "codegraph-callees",
    { symbol: "f", limit: 2 },
    "ok",
    [["bin", ["callees", "f", "-l", "2"], "/wt"]],
  ],
  [
    "codegraph-callees",
    { symbol: "f" },
    "ok",
    [["bin", ["callees", "f"], "/wt"]],
  ],
  ["codegraph-impact", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-impact",
    { symbol: "a\nb" },
    "Tool error: symbol must not contain shell metacharacters",
    [],
  ],
  ["codegraph-impact", {}, "codegraph-impact requires 'symbol'.", []],
  [
    "codegraph-impact",
    { symbol: "-x" },
    "Tool error: symbol must not start with '-'",
    [],
  ],
  [
    "codegraph-impact",
    { symbol: "f", depth: 4 },
    "ok",
    [["bin", ["impact", "f", "-d", "4"], "/wt"]],
  ],
  [
    "codegraph-impact",
    { symbol: "f" },
    "ok",
    [["bin", ["impact", "f"], "/wt"]],
  ],
  ["codegraph-affected", { extra: 1 }, "Tool error: unknown key: extra", []],
  [
    "codegraph-affected",
    {},
    "codegraph-affected requires a non-empty 'files' array.",
    [],
  ],
  [
    "codegraph-affected",
    { files: [] },
    "codegraph-affected requires a non-empty 'files' array.",
    [],
  ],
  [
    "codegraph-affected",
    { files: ["a.ts", "../b"] },
    "Tool error: file must stay inside the repository",
    [],
  ],
  [
    "codegraph-affected",
    { files: ["-x"] },
    "Tool error: file must not start with '-'",
    [],
  ],
  [
    "codegraph-affected",
    { files: ["a|b"] },
    "Tool error: file must not contain shell metacharacters",
    [],
  ],
  [
    "codegraph-affected",
    { files: ["a.ts", "", "b.ts"], depth: 3 },
    "ok",
    [["bin", ["affected", "a.ts", "b.ts", "-d", "3"], "/wt"]],
  ],
  [
    "codegraph-affected",
    { files: ["a.ts"] },
    "ok",
    [["bin", ["affected", "a.ts"], "/wt"]],
  ],
];

/** The same tools when codegraph exits with an error. */
const FAILED: typeof ROWS = [
  [
    "codegraph-query",
    { search: "a", limit: 0 },
    "codegraph query exited 2: boom",
    [["bin", ["query", "a"], "/wt"]],
  ],
  [
    "codegraph-node",
    { name: "A", file: "src/a.ts", symbolsOnly: true },
    "codegraph node exited 2: boom",
    [["bin", ["node", "A", "-f", "src/a.ts", "--symbols-only"], "/wt"]],
  ],
  [
    "codegraph-explore",
    { query: "a" },
    "codegraph explore exited 2: boom",
    [["bin", ["explore", "a"], "/wt"]],
  ],
  [
    "codegraph-callers",
    { symbol: "f" },
    "codegraph callers exited 2: boom",
    [["bin", ["callers", "f"], "/wt"]],
  ],
  [
    "codegraph-callees",
    { symbol: "f" },
    "codegraph callees exited 2: boom",
    [["bin", ["callees", "f"], "/wt"]],
  ],
  [
    "codegraph-impact",
    { symbol: "f" },
    "codegraph impact exited 2: boom",
    [["bin", ["impact", "f"], "/wt"]],
  ],
  [
    "codegraph-affected",
    { files: ["a.ts"] },
    "codegraph affected exited 2: boom",
    [["bin", ["affected", "a.ts"], "/wt"]],
  ],
];

async function check(rows: typeof ROWS, code: number, stderr: string) {
  let calls: unknown[] = [];
  const tools = codegraphTools("bin", "/wt", (...call) => {
    calls.push(call);
    return Promise.resolve({ code, stdout: code ? "" : "ok", stderr });
  });
  for (const [name, args, answer, expected] of rows) {
    calls = [];
    const found = tools.find((tool) => tool.name === name);
    assert.ok(found, name);
    const what = `${name} ${JSON.stringify(args)}`;
    assert.equal(await found.run(args), answer, what);
    assert.deepEqual(calls, expected, what);
  }
}

test("codegraphTools offers the same seven tools in the same order", () => {
  const tools = codegraphTools("bin", "/wt");
  assert.equal(
    JSON.stringify(tools.map(({ name, tool }) => ({ name, tool }))),
    JSON.stringify(SCHEMAS),
  );
});

test("each codegraph tool answers and calls codegraph the same way", async () => {
  await check(ROWS, 0, "");
});

test("each codegraph tool reports a failed command the same way", async () => {
  await check(FAILED, 2, " boom ");
});
