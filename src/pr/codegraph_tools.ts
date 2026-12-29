import type { ToolHandler } from "../ai/mermaid_loop.ts";
import { pathExists, runCommand } from "./checkout.ts";
import {
  detect,
  ensureCodegraphForReview,
  type Presence,
} from "../tools/codegraph.ts";
import {
  createCodegraphRunner,
  LOCAL_CODEGRAPH_DIR,
  runCodegraphTool,
  SERVER_CODEGRAPH_DIR,
  type CodegraphRunner,
} from "../tools/codegraph_exec.ts";
import { log } from "../util/log.ts";
import { remove } from "../util/runtime.ts";
import {
  guardToolArgs,
  rejectEscapingPath,
  rejectFlagLike,
} from "./codegraph_tool_args.ts";

// Each codegraph subcommand as its own tool, no synthesis step in between,
// verified against the installed `codegraph <command> --help` output.

type Args = Record<string, unknown>;

function str(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function num(args: Args, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function strArray(args: Args, key: string): string[] {
  const value = args[key];
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

/** Whether git tracks anything under `dir` in `worktree`, so the folder came
 * with the repository. The match ignores letter case: on a case-insensitive
 * disk (macOS, Windows) a committed `.CodeGraph` is the same folder as
 * `.codegraph`. `undefined` when git cannot answer: the caller then cannot
 * trust the folder either. */
async function tracked(
  worktree: string,
  dir: string,
): Promise<boolean | undefined> {
  try {
    const result = await runCommand(
      "git",
      ["--icase-pathspecs", "ls-files", "-z", "--", dir],
      worktree,
    );
    if (result.code !== 0) return undefined;
    return result.stdout !== "";
  } catch {
    return undefined;
  }
}

export async function ensureCodegraphIndex(
  binary: string,
  worktree: string,
  runner: CodegraphRunner,
  indexDir = SERVER_CODEGRAPH_DIR,
): Promise<void> {
  const started = performance.now();
  const indexPath = `${worktree}/${indexDir}`;
  // The server index is the product's own. A .codegraph the repository
  // commits is the pull request author's, so it is never synced: it is
  // removed and a new index is built. The local CLI folder is the user's.
  // When git cannot say whether the folder is tracked, it is not trusted.
  if (indexDir !== LOCAL_CODEGRAPH_DIR && (await pathExists(indexPath))) {
    const committed = await tracked(worktree, indexDir);
    if (committed !== false) {
      log(
        "codegraph",
        committed
          ? "the repository commits .codegraph, building a new index"
          : "cannot read whether the repository commits .codegraph, building a new index",
      );
      await remove(indexPath, { recursive: true });
    }
  }
  const fresh = !(await pathExists(indexPath));
  const initCmd =
    indexDir === LOCAL_CODEGRAPH_DIR ? ["init", "-y", "."] : ["init", "."];
  let result = await runner(binary, fresh ? initCmd : ["sync", "."], worktree);
  if (
    !fresh &&
    result.code !== 0 &&
    /lock/i.test(result.stderr + result.stdout)
  ) {
    await runner(binary, ["unlock", "."], worktree);
    result = await runner(binary, ["sync", "."], worktree);
  }
  if (result.code !== 0) {
    result = await runner(binary, ["index", "."], worktree);
  }
  if (result.code !== 0) {
    throw new Error(
      `codegraph ${fresh ? "init" : "sync"} failed: ${
        result.stderr.trim() || result.stdout.trim()
      }`,
    );
  }
  const indexed =
    result.stdout.match(/Indexed ([\d.]+) files/)?.[1] ??
    result.stdout.match(/Synced (\d+) changed files/)?.[1] ??
    "?";
  log(
    "codegraph",
    `${fresh ? "init" : "sync"} · ${indexed} files · ${(
      (performance.now() - started) /
      1000
    ).toFixed(1)}s`,
  );
}

/** Resolves the codegraph binary for a review. `detect` is the default and
 * never installs: the exiting `ensureCodegraph` is for a one-time
 * `init`/`remake`/`serve` setup step, not for a single review that happens to
 * want this tool. With `allowInstall` (`--allow-tool-install`) a missing or
 * mismatched install is resolved through `ensureCodegraphForReview`, which
 * installs without prompting and returns a reason instead of exiting.
 *
 * `worktree` is the checkout to index, made by the caller
 * (`prepareReviewTools`), which needs it for search too. It is asked for only
 * once a codegraph binary is there. */
export async function prepareCodegraphTools(
  worktree: () => Promise<string>,
  options: {
    detect?: () => Promise<Presence>;
    allowInstall?: boolean;
    /** Overrides the install step, for tests. */
    ensure?: () => Promise<{ path: string } | { reason: string }>;
  } = {},
): Promise<ToolHandler[]> {
  const detectPresence = options.detect ?? detect;
  const ensure =
    options.ensure ??
    (() =>
      ensureCodegraphForReview({
        allowInstall: options.allowInstall,
        interactive: false,
      }));
  try {
    const presence = await detectPresence();
    let binary = presence.state === "ok" ? presence.path : null;
    if (binary === null && options.allowInstall) {
      const resolved = await ensure();
      if ("path" in resolved) {
        binary = resolved.path;
      } else {
        log("codegraph", `tools unavailable · ${resolved.reason}`);
        return [];
      }
    }
    if (binary === null) {
      log("codegraph", `tools unavailable · codegraph is ${presence.state}`);
      return [];
    }
    const tree = await worktree();
    const cgRun = createCodegraphRunner(SERVER_CODEGRAPH_DIR);
    await ensureCodegraphIndex(binary, tree, cgRun);
    return codegraphTools(binary, tree, cgRun);
  } catch (error) {
    log("codegraph", `tools unavailable · ${String(error)}`);
    return [];
  }
}

/** Tool schemas for the remote bridge (runs are proxied to the CLI). */
export function codegraphToolHandlersForBridge(): ToolHandler[] {
  return codegraphTools(
    "codegraph",
    ".",
    createCodegraphRunner(SERVER_CODEGRAPH_DIR),
  );
}

/** Runs one codegraph command in the reviewed tree. */
type RunCodegraph = (args: string[]) => Promise<string>;

function codegraphQueryTool(run: RunCodegraph): ToolHandler {
  return {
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["search", "kind", "limit"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const search = str(a, "search");
      if (!search) {
        return Promise.resolve("codegraph-query requires 'search'.");
      }
      const flag = rejectFlagLike(search, "search");
      if (flag) return Promise.resolve(flag);
      const kind = str(a, "kind");
      if (kind) {
        const kindFlag = rejectFlagLike(kind, "kind");
        if (kindFlag) return Promise.resolve(kindFlag);
      }
      const limit = num(a, "limit");
      return run([
        "query",
        search,
        ...(kind ? ["-k", kind] : []),
        ...(limit ? ["-l", String(limit)] : []),
      ]);
    },
  };
}

function codegraphNodeTool(run: RunCodegraph): ToolHandler {
  return {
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
            name: {
              type: "string",
              description: "A symbol name to look up.",
            },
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["name", "file", "symbolsOnly"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const name = str(a, "name");
      const file = str(a, "file");
      if (!name && !file) {
        return Promise.resolve("codegraph-node requires 'name' or 'file'.");
      }
      if (name) {
        // codegraph reads `name` as a file when it contains a slash, so hold
        // it to the same in-repo check as `file`.
        const nameErr = rejectEscapingPath(name);
        if (nameErr) return Promise.resolve(nameErr);
      }
      if (file) {
        const pathErr = rejectEscapingPath(file);
        if (pathErr) return Promise.resolve(pathErr);
      }
      return run([
        "node",
        ...(name ? [name] : []),
        ...(file ? ["-f", file] : []),
        ...(a.symbolsOnly ? ["--symbols-only"] : []),
      ]);
    },
  };
}

function codegraphExploreTool(run: RunCodegraph): ToolHandler {
  return {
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["query", "maxFiles"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const query = str(a, "query");
      if (!query) {
        return Promise.resolve("codegraph-explore requires 'query'.");
      }
      const flag = rejectFlagLike(query, "query");
      if (flag) return Promise.resolve(flag);
      const parts = query.split(/\s+/).filter(Boolean);
      for (const part of parts) {
        const partFlag = rejectFlagLike(part, "query");
        if (partFlag) return Promise.resolve(partFlag);
      }
      const maxFiles = num(a, "maxFiles");
      return run([
        "explore",
        ...parts,
        ...(maxFiles ? ["--max-files", String(maxFiles)] : []),
      ]);
    },
  };
}

function codegraphCallersTool(run: RunCodegraph): ToolHandler {
  return {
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["symbol", "limit"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const symbol = str(a, "symbol");
      if (!symbol) {
        return Promise.resolve("codegraph-callers requires 'symbol'.");
      }
      const flag = rejectFlagLike(symbol, "symbol");
      if (flag) return Promise.resolve(flag);
      const limit = num(a, "limit");
      return run(["callers", symbol, ...(limit ? ["-l", String(limit)] : [])]);
    },
  };
}

function codegraphCalleesTool(run: RunCodegraph): ToolHandler {
  return {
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["symbol", "limit"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const symbol = str(a, "symbol");
      if (!symbol) {
        return Promise.resolve("codegraph-callees requires 'symbol'.");
      }
      const flag = rejectFlagLike(symbol, "symbol");
      if (flag) return Promise.resolve(flag);
      const limit = num(a, "limit");
      return run(["callees", symbol, ...(limit ? ["-l", String(limit)] : [])]);
    },
  };
}

function codegraphImpactTool(run: RunCodegraph): ToolHandler {
  return {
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["symbol", "depth"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const symbol = str(a, "symbol");
      if (!symbol) {
        return Promise.resolve("codegraph-impact requires 'symbol'.");
      }
      const flag = rejectFlagLike(symbol, "symbol");
      if (flag) return Promise.resolve(flag);
      const depth = num(a, "depth");
      return run(["impact", symbol, ...(depth ? ["-d", String(depth)] : [])]);
    },
  };
}

function codegraphAffectedTool(run: RunCodegraph): ToolHandler {
  return {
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
    run: (args) => {
      const a = args as Args;
      const keys = new Set(["files", "depth"]);
      const guard = guardToolArgs(a, keys);
      if (guard) return Promise.resolve(guard);
      const files = strArray(a, "files");
      if (files.length === 0) {
        return Promise.resolve(
          "codegraph-affected requires a non-empty 'files' array.",
        );
      }
      for (const file of files) {
        const pathErr = rejectEscapingPath(file);
        if (pathErr) return Promise.resolve(pathErr);
      }
      const depth = num(a, "depth");
      return run([
        "affected",
        ...files,
        ...(depth ? ["-d", String(depth)] : []),
      ]);
    },
  };
}

export function codegraphTools(
  binary: string,
  worktree: string,
  runner: CodegraphRunner = createCodegraphRunner(SERVER_CODEGRAPH_DIR),
): ToolHandler[] {
  const run = (args: string[]) =>
    runCodegraphTool(binary, args, worktree, runner);
  return [
    codegraphQueryTool(run),
    codegraphNodeTool(run),
    codegraphExploreTool(run),
    codegraphCallersTool(run),
    codegraphCalleesTool(run),
    codegraphImpactTool(run),
    codegraphAffectedTool(run),
  ];
}
