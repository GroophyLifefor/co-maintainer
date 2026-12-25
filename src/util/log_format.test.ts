import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

// Each case runs in its own process, so what is asserted is what really
// reaches stdout and stderr, however the line is written.
const LOG_MODULE = new URL("./log.ts", import.meta.url).href;

function runLog(
  body: string,
  format?: string,
): { stdout: string; stderr: string } {
  const env = { ...process.env };
  delete env.CM_LOG_FORMAT;
  if (format !== undefined) env.CM_LOG_FORMAT = format;
  const script = `const { log, timed, withCliLogsToStderr, withLogSink } = await import(${JSON.stringify(LOG_MODULE)});\n${body}`;
  const done = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { env, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(done.status, 0, done.stderr);
  return { stdout: done.stdout, stderr: done.stderr };
}

function parseOneLine(output: string): Record<string, unknown> {
  assert.match(output, /^[^\n]+\n$/, `expected one line, got: ${output}`);
  return JSON.parse(output) as Record<string, unknown>;
}

function assertEntry(output: string, phase: string, message: string): void {
  const entry = parseOneLine(output);
  assert.deepEqual(Object.keys(entry).sort(), ["message", "phase", "time"]);
  assert.equal(entry.phase, phase);
  assert.equal(entry.message, message);
  const time = String(entry.time);
  assert.equal(new Date(time).toISOString(), time);
}

test("CM_LOG_FORMAT=json writes one JSON line to stdout", () => {
  const out = runLog(`log("serve", "listening on 3000");`, "json");
  assertEntry(out.stdout, "serve", "listening on 3000");
  assert.equal(out.stderr, "");
});

test("the JSON line goes to stderr inside withCliLogsToStderr", () => {
  const out = runLog(
    `await withCliLogsToStderr(async () => log("review", "reading the diff"));`,
    "json",
  );
  assert.equal(out.stdout, "");
  assertEntry(out.stderr, "review", "reading the diff");
});

test("newlines and quotes stay inside one JSON line", () => {
  const message = 'first "quoted"\nsecond';
  const out = runLog(`log("serve", ${JSON.stringify(message)});`, "json");
  assertEntry(out.stdout, "serve", message);
});

test("the variable is read at each call, not at import", () => {
  const out = runLog(
    `log("a", "one");
process.env.CM_LOG_FORMAT = "json";
log("b", "two");
delete process.env.CM_LOG_FORMAT;
log("c", "three");`,
  );
  const lines = out.stdout.split("\n");
  assert.equal(lines.length, 4, out.stdout);
  assert.equal(lines[0], "[a] one");
  assertEntry(`${lines[1]}\n`, "b", "two");
  assert.equal(lines[2], "[c] three");
});

test("timed() follows the JSON format", () => {
  const out = runLog(`await timed("a step", true, async () => {});`, "json");
  const entry = parseOneLine(out.stdout);
  assert.equal(entry.phase, "time");
  assert.match(String(entry.message), /^a step · \d+\.\d\ds$/);
});

test("unset, empty and other values keep the text format", () => {
  for (const format of [undefined, "", "text", "JSON", "json "]) {
    const out = runLog(`log("serve", "listening on 3000");`, format);
    assert.equal(
      out.stdout,
      "[serve] listening on 3000\n",
      `CM_LOG_FORMAT=${JSON.stringify(format)}`,
    );
    assert.equal(out.stderr, "");
  }
});

test("inside a job the sink gets (phase, message) and the console gets nothing", () => {
  const out = runLog(
    `const got = [];
await withLogSink(
  (...args) => got.push(args),
  async () => log("job", 'a "quoted"\\nline'),
);
process.stdout.write(JSON.stringify(got));`,
    "json",
  );
  assert.deepEqual(JSON.parse(out.stdout), [["job", 'a "quoted"\nline']]);
  assert.equal(out.stderr, "");
});

test("the serve options table documents CM_LOG_FORMAT=json", () => {
  const page = readFileSync(
    new URL("../../docs/docs/serve.md", import.meta.url),
    "utf8",
  );
  const row = page
    .split("\n")
    .find(
      (line) => line.startsWith("|") && line.includes("CM_LOG_FORMAT=json"),
    );
  assert.ok(row, "no CM_LOG_FORMAT=json row in docs/docs/serve.md");
  for (const word of ["JSON", "time", "phase", "message"]) {
    assert.ok(row.includes(word), `the row does not mention ${word}: ${row}`);
  }
});
