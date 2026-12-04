/** `--debug` prints one line per `gh` or HTTP call on stderr. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  debugCallLine,
  ghArgsCall,
  noteDebugCall,
  setDebugCalls,
  debugCallCount,
} from "./debug_calls.ts";

test("ghArgsCall reads the method and endpoint of a gh api call", () => {
  assert.deepEqual(ghArgsCall(["api", "repos/o/r/commits?page=2"]), {
    method: "GET",
    endpoint: "repos/o/r/commits?page=2",
  });
  assert.deepEqual(
    ghArgsCall(["api", "-X", "POST", "graphql", "--input", "-"]),
    { method: "POST", endpoint: "graphql" },
  );
  assert.equal(ghArgsCall(["auth", "status"]), undefined);
});

test("ghArgsCall skips option values that come before the endpoint", () => {
  assert.deepEqual(
    ghArgsCall([
      "api",
      "-F",
      "state=open",
      "-H",
      "Accept: x",
      "repos/o/r/issues",
    ]),
    { method: "GET", endpoint: "repos/o/r/issues" },
  );
});

test("noteDebugCall prints only when --debug is on, one line per call", () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: string) => lines.push(line);
  try {
    setDebugCalls(false);
    noteDebugCall("gh", "GET", "rate_limit");
    assert.deepEqual(lines, []);
    setDebugCalls(true);
    noteDebugCall("gh", "GET", "repos/o/r");
    noteDebugCall("http", "POST", "graphql");
    assert.deepEqual(lines, [
      debugCallLine("gh", "GET", "repos/o/r"),
      "[http] POST graphql",
    ]);
    assert.equal(debugCallCount(), 2);
  } finally {
    console.error = original;
    setDebugCalls(false);
  }
});

test("ghArgsCall reads the method from --method=VALUE and -XVALUE", () => {
  assert.deepEqual(ghArgsCall(["api", "--method=POST", "graphql"]), {
    method: "POST",
    endpoint: "graphql",
  });
  assert.deepEqual(ghArgsCall(["api", "-XDELETE", "repos/o/r/x"]), {
    method: "DELETE",
    endpoint: "repos/o/r/x",
  });
});
