/** The job log panel of the client script, run against a stand-in DOM. The
 * trace is everything the panel does to the page and the network, in order. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

import { client } from "./client.ts";

type Handler = () => void;
type Trace = string[];

class El {
  attrs = new Map<string, string>();
  listeners = new Map<string, Handler[]>();
  children: El[] = [];
  parts = new Map<string, El>();
  parent: El | null = null;
  scrollTop = 0;
  clientHeight = 100;
  scrollHeight = 100;
  #text = "";
  #class = "";
  #hidden = false;
  readonly name: string;
  readonly trace: Trace;

  constructor(name: string, trace: Trace) {
    this.name = name;
    this.trace = trace;
  }
  get textContent() {
    return this.#text;
  }
  set textContent(value: string) {
    this.#text = value;
    this.trace.push(`${this.name}.text=${value}`);
  }
  get className() {
    return this.#class;
  }
  set className(value: string) {
    this.#class = value;
    this.trace.push(`${this.name}.class=${value}`);
  }
  get hidden() {
    return this.#hidden;
  }
  set hidden(value: boolean) {
    this.#hidden = value;
    this.trace.push(`${this.name}.hidden=${value}`);
  }
  getAttribute(key: string) {
    return this.attrs.get(key) ?? null;
  }
  setAttribute(key: string, value: string) {
    this.attrs.set(key, value);
    this.trace.push(`${this.name}[${key}]=${value}`);
  }
  querySelector(selector: string) {
    return this.parts.get(selector) ?? null;
  }
  querySelectorAll() {
    return this.children.filter((child) => child.attrs.has("data-seq"));
  }
  appendChild(child: El) {
    child.parent = this;
    this.children.push(child);
    this.trace.push(`${this.name}+${child.name}`);
  }
  remove() {
    const list = this.parent!.children;
    list.splice(list.indexOf(this), 1);
    this.trace.push(`${this.name}.remove`);
  }
  replaceChildren() {
    this.children = [];
    this.trace.push(`${this.name}.replaceChildren`);
  }
  addEventListener(event: string, handler: Handler) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), handler]);
    this.trace.push(`${this.name}.on(${event})`);
  }
  fire(event: string) {
    for (const handler of this.listeners.get(event) ?? []) handler();
  }
}

const SELECTORS = {
  ".log": "log",
  "[data-log-jump]": "jump",
  "[data-log-count]": "count",
  "[data-log-pause]": "pause",
  "[data-log-clear]": "clear",
  "[data-log-state]": "status",
  "[data-log-error]": "error",
};

interface Options {
  attrs?: Record<string, string>;
  without?: string[];
  abort?: boolean;
  noFetch?: boolean;
}

interface Call {
  url: string;
  init: { headers: Record<string, string>; signal?: AbortSignal };
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function world(options: Options = {}) {
  const trace: Trace = [];
  const calls: Call[] = [];
  const intervals = new Map<number, { run: Handler; ms: number }>();
  const panel = new El("panel", trace);
  for (const [key, value] of Object.entries({
    "data-job": "job 1",
    "data-live": "1",
    "data-seq": "0",
    ...options.attrs,
  })) {
    panel.attrs.set(key, value);
  }
  const parts: Record<string, El> = {};
  for (const [selector, name] of Object.entries(SELECTORS)) {
    if (options.without?.includes(name)) continue;
    parts[name] = new El(name, trace);
    panel.parts.set(selector, parts[name]!);
  }
  if (parts.jump) parts.jump.parts.set("span", new El("jumpN", trace));
  const context = createContext({
    window: { addEventListener() {} },
    document: {
      addEventListener() {},
      createElement: (tag: string) => new El(tag, trace),
    },
    fetch: options.noFetch
      ? undefined
      : (url: string, init: Call["init"]) => {
          trace.push(`fetch ${url}`);
          return new Promise((resolve, reject) => {
            calls.push({ url, init, resolve, reject });
          });
        },
    AbortController: options.abort === false ? undefined : AbortController,
    TextDecoder,
    setInterval: (run: Handler, ms: number) => {
      const id = intervals.size + 1;
      intervals.set(id, { run, ms });
      trace.push(`setInterval ${ms}`);
      return id;
    },
    clearInterval: (id: number) => trace.push(`clearInterval ${id}`),
    setTimeout,
  });
  runInContext(client, context);
  const start = () => context.startLogPanel(panel) as unknown;
  const drain = () => {
    const seen = trace.join("\n");
    trace.length = 0;
    return seen;
  };
  return { panel, parts, calls, intervals, start, drain };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

const line = (seq: number, message = `line ${seq}`, level = "info") => ({
  seq,
  at: "not a date",
  level,
  message,
});

const json = (body: unknown) => ({ ok: true, json: async () => body });

/** A stream response that hands out the given chunks, then ends. */
function streamOf(...chunks: string[]) {
  const encoder = new TextEncoder();
  const queue = chunks.map((chunk) => encoder.encode(chunk));
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () =>
          queue.length
            ? { done: false, value: queue.shift() }
            : { done: true, value: undefined },
      }),
    },
  };
}

const lineTexts = (log: El) =>
  log.children.map((p) => p.children.map((c) => c.textContent).join(" "));

const added = (seq: number, count: string, extra: string[] = []) => [
  ...extra,
  `time.text=--:--:--`,
  `span.text=line ${seq}`,
  `p+time`,
  `p+span`,
  `log+p`,
  `error.text=`,
  `error.hidden=true`,
  `count.text=${count}`,
  `jumpN.text=`,
  `jump.hidden=true`,
];

test("a live panel starts in this order, once", () => {
  const { panel, calls, intervals, start, drain } = world();
  assert.equal(start(), undefined);
  assert.equal(
    drain(),
    [
      "panel[data-started]=1",
      "jump.on(click)",
      "log.on(scroll)",
      "pause.on(click)",
      "clear.on(click)",
      "count.text=0 lines",
      "jumpN.text=",
      "jump.hidden=true",
      "fetch /api/jobs/job%201/logs/stream?from=0",
      "setInterval 1000",
    ].join("\n"),
  );
  assert.deepEqual(
    { ...calls[0]!.init.headers },
    { accept: "text/event-stream", "x-requested-with": "co-maintainer" },
  );
  assert.equal(calls[0]!.init.signal!.aborted, false);
  assert.equal(intervals.size, 1);
  assert.equal(panel.getAttribute("data-started"), "1");
  start();
  assert.equal(drain(), "");
});

test("a panel without a log is only marked as started", () => {
  const { start, drain } = world({ without: ["log"] });
  assert.equal(start(), undefined);
  assert.equal(drain(), "panel[data-started]=1");
});

test("a finished panel neither streams nor polls", () => {
  const { calls, intervals, start } = world({ attrs: { "data-live": "0" } });
  start();
  assert.equal(calls.length + intervals.size, 0);
});

test("a panel with only a log, and no job or fetch, does not fail", () => {
  const bare = world({
    without: ["jump", "count", "pause", "clear", "status", "error"],
    attrs: { "data-job": "", "data-seq": "x" },
  });
  bare.start();
  bare.intervals.get(1)!.run();
  assert.equal(
    bare.drain(),
    "panel[data-started]=1\nlog.on(scroll)\nsetInterval 1000",
  );
  const offline = world({ noFetch: true });
  offline.start();
  assert.equal(offline.intervals.size, 1);
});

test("stream frames add new lines and skip repeats and broken data", async () => {
  const { parts, calls, start, drain } = world();
  start();
  drain();
  const first = JSON.stringify(line(1));
  calls[0]!.resolve(
    streamOf(
      `data: ${first.slice(0, 10)}`,
      `${first.slice(10)}\n\n: ping\n\ndata: {broken\n\ndata: ${first}\n\n`,
      `event: log\ndata:${JSON.stringify(line(2, "line 2", "warn"))}\n\n`,
    ),
  );
  await settle();
  assert.equal(
    drain(),
    [
      ...added(1, "1 line", ["p.class=", "p[data-seq]=1"]),
      ...added(2, "2 lines", ["p.class=warn", "p[data-seq]=2"]),
    ].join("\n"),
  );
  assert.deepEqual(lineTexts(parts.log!), [
    "--:--:-- line 1",
    "--:--:-- line 2",
  ]);
});

test("a lost stream shows the error until a line arrives", async () => {
  for (const respond of [
    (call: Call) => call.resolve({ ok: false }),
    (call: Call) => call.resolve({ ok: true, body: null }),
    (call: Call) => call.reject(new Error("offline")),
  ]) {
    const { parts, calls, intervals, start, drain } = world();
    start();
    drain();
    respond(calls[0]!);
    await settle();
    assert.equal(
      drain(),
      "error.text=Log connection lost. Reconnecting...\nerror.hidden=false",
    );
    intervals.get(1)!.run();
    calls[1]!.resolve(json({ status: "running", logs: [line(1)] }));
    await settle();
    assert.equal(parts.error!.textContent, "");
    assert.equal(parts.error!.hidden, true);
  }
});

test("a failed poll of a live job shows the error", async () => {
  for (const respond of [
    (call: Call) => call.resolve({ ok: false }),
    (call: Call) => call.reject(new Error("offline")),
  ]) {
    const { calls, intervals, start, drain } = world();
    start();
    drain();
    intervals.get(1)!.run();
    assert.equal(calls[1]!.url, "/api/jobs/job%201");
    assert.deepEqual(
      { ...calls[1]!.init.headers },
      { "x-requested-with": "co-maintainer" },
    );
    respond(calls[1]!);
    await settle();
    assert.equal(
      drain(),
      "fetch /api/jobs/job%201\nerror.text=Log connection lost. Reconnecting...\nerror.hidden=false",
    );
  }
});

test("a poll that finds the job ended stops the stream and the timer", async () => {
  for (const [status, label, tone] of [
    ["failed", "Failed", "danger"],
    ["canceled", "Canceled", "warn"],
    ["done", "Done", "ok"],
  ]) {
    const { calls, intervals, start, drain } = world();
    start();
    intervals.get(1)!.run();
    drain();
    calls[1]!.resolve(json({ status, logs: [] }));
    await settle();
    assert.equal(
      drain(),
      [
        "error.text=",
        "error.hidden=true",
        "panel[data-live]=0",
        `panel[data-status]=${label}`,
        "clear.hidden=true",
        `status.class=badge ${tone}`,
        `status.text=${label}`,
        "error.text=",
        "error.hidden=true",
        "clearInterval 1",
      ].join("\n"),
    );
    assert.equal(calls[0]!.init.signal!.aborted, true);
    calls[0]!.reject(new Error("aborted"));
    await settle();
    assert.equal(drain(), "", "an aborted stream is not a lost connection");
  }
});

test("without AbortController a failed stream still shows the error", async () => {
  const { calls, start, parts } = world({ abort: false });
  start();
  assert.equal(calls[0]!.init.signal, undefined);
  calls[0]!.reject(new Error("offline"));
  await settle();
  assert.equal(parts.error!.hidden, false);
});

test("pause holds lines, resume adds them in seq order", async () => {
  const { parts, calls, intervals, start, drain } = world();
  start();
  parts.pause!.fire("click");
  drain();
  intervals.get(1)!.run();
  calls[1]!.resolve(json({ status: "failed", logs: [line(3), line(2)] }));
  await settle();
  assert.equal(parts.log!.children.length, 0);
  assert.equal(parts.status!.textContent, "Paused");
  parts.pause!.fire("click");
  assert.equal(parts.pause!.textContent, "Pause");
  assert.equal(parts.status!.textContent, "Failed");
  assert.equal(parts.status!.className, "badge danger");
  assert.deepEqual(lineTexts(parts.log!), [
    "--:--:-- line 2",
    "--:--:-- line 3",
  ]);
});

test("the pause button names its state", () => {
  const { parts, start, drain } = world();
  start();
  drain();
  parts.pause!.fire("click");
  parts.pause!.fire("click");
  assert.equal(
    drain(),
    [
      "pause.text=Resume",
      "status.class=badge ",
      "status.text=Paused",
      "pause.text=Pause",
      "status.class=badge ",
      "status.text=Running",
    ].join("\n"),
  );
});

test("clear empties the view and does not bring held lines back", async () => {
  const { parts, calls, intervals, start, drain } = world();
  start();
  parts.pause!.fire("click");
  intervals.get(1)!.run();
  calls[1]!.resolve(json({ status: "running", logs: [line(5)] }));
  await settle();
  drain();
  parts.clear!.fire("click");
  assert.equal(
    drain(),
    [
      "log.replaceChildren",
      "p.class=log-empty dim",
      "span.text=No log lines yet. New lines appear here as the job runs.",
      "p+span",
      "log+p",
      "count.text=0 lines",
      "jumpN.text=",
      "jump.hidden=true",
    ].join("\n"),
  );
  parts.pause!.fire("click");
  intervals.get(1)!.run();
  calls[2]!.resolve(json({ status: "running", logs: [line(5), line(6)] }));
  await settle();
  assert.deepEqual(lineTexts(parts.log!), ["--:--:-- line 6"]);
});

test("lines below the view are counted until the reader jumps down", async () => {
  const { parts, calls, intervals, start } = world();
  const log = parts.log!;
  const jumpN = parts.jump!.querySelector("span")!;
  start();
  log.scrollHeight = 500;
  intervals.get(1)!.run();
  calls[1]!.resolve(json({ status: "running", logs: [line(1), line(2)] }));
  await settle();
  assert.equal(jumpN.textContent, "(2)");
  assert.equal(parts.jump!.hidden, false);
  log.fire("scroll");
  assert.equal(parts.jump!.hidden, false);
  parts.jump!.fire("click");
  assert.equal(log.scrollTop, 500);
  assert.equal(parts.jump!.hidden, true);
  log.scrollTop = 0;
  intervals.get(1)!.run();
  calls[2]!.resolve(json({ status: "running", logs: [line(3)] }));
  await settle();
  assert.equal(jumpN.textContent, "(1)");
  log.scrollTop = 400;
  log.fire("scroll");
  assert.equal(parts.jump!.hidden, true);
});

test("the rendered lines and last seq are the starting point", () => {
  const { parts, calls, start } = world({ attrs: { "data-seq": "7" } });
  const rendered = new El("p", []);
  rendered.attrs.set("data-seq", "7");
  parts.log!.children.push(rendered);
  start();
  assert.equal(parts.count!.textContent, "1 line");
  assert.match(calls[0]!.url, /from=7$/);
});
