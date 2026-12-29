/** What the push review client sends, prints and exits with, step by step,
 * against a scripted server over HTTP in this process. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { CliError, EXIT_RUNTIME } from "../errors.ts";
import { runRemotePushReview } from "./push_client.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { makeTempDirSync, removeSync } from "../util/runtime.ts";

isolateTestFile();
delete process.env.CM_REMOTE_HOST;
delete process.env.CM_REMOTE_TOKEN;
delete process.env.CM_REMOTE_BYOK;

type Reply = [status: number, body: unknown];
type Sent = { path: string; body: Record<string, unknown> };

let server: Server;
let host = "";
let replies: Reply[] = [];
let sent: Sent[] = [];
let root = "";
const shas: string[] = [];
const home = process.cwd();

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

before(async () => {
  root = makeTempDirSync({ prefix: "cm-push-client-" });
  git("init", "--initial-branch=main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("remote", "add", "origin", "https://github.com/acme/widgets.git");
  for (const n of [0, 1, 2]) {
    writeFileSync(`${root}/x.ts`, `export const y = ${n};\n`);
    git("add", "x.ts");
    git("commit", "-m", `c${n}`);
    shas.push(git("rev-parse", "HEAD"));
  }
  process.chdir(root);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      sent.push({
        path: req.url ?? "",
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      const [status, body] = replies.shift() ?? [500, {}];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  host = `http://127.0.0.1:${typeof address === "object" && address?.port}`;
});

after(() => {
  process.chdir(home);
  server?.closeAllConnections();
  server?.close();
  removeSync(root, { recursive: true });
});

const handshake = (patch: Record<string, unknown> = {}): Reply => [
  200,
  {
    schemaVersion: 1,
    minClientSchema: 1,
    serverVersion: "9.9.9",
    repo: { fullName: "acme/widgets" },
    sync: { intervalSeconds: 0 },
    limits: { maxBodyBytes: 1_000_000 },
    features: ["push"],
    ...patch,
  },
];
const accepted: Reply = [202, { jobId: "job_1" }];
const refused = (code: string, detail?: unknown): Reply => [
  409,
  { error: { code, message: `refused: ${code}`, detail } },
];
const sync = (patch: Record<string, unknown>): Reply => [
  200,
  { status: "running", logs: [], result: null, abort: null, ...patch },
];
const done = sync({ status: "done", result: { findings: [] } });

async function review(
  script: Reply[],
  patch: Record<string, unknown> = {},
): Promise<{ out: string[]; err: string[]; error?: CliError }> {
  replies = [...script];
  sent = [];
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  console.log = (line: string) => void out.push(line);
  console.error = (line: string) => void err.push(line);
  try {
    await runRemotePushReview({
      mode: "remote",
      range: { before: shas[1]!, after: shas[2]! },
      remoteHost: host,
      remoteToken: "cmr_test",
      json: false,
      ...patch,
    } as unknown as Parameters<typeof runRemotePushReview>[0]);
    assert.equal(process.exitCode, 0);
    return { out, err };
  } catch (thrown) {
    assert.ok(thrown instanceof CliError, String(thrown));
    return { out, err, error: thrown };
  } finally {
    console.log = log;
    console.error = error;
    process.exitCode = undefined;
  }
}

const paths = () => sent.map((call) => call.path.replace("/api/remote/", ""));

test("a wider range is submitted once, then the review is followed to its end", async () => {
  const run = await review([
    handshake(),
    refused("range_extend", { before: shas[0] }),
    [202, { jobId: "job_1", attached: true }],
    sync({ logs: [{ seq: 4, message: "reading" }] }),
    done,
  ]);
  assert.deepEqual(paths(), [
    "handshake",
    "reviews",
    "reviews",
    "reviews/job_1/sync",
    "reviews/job_1/sync",
  ]);
  const befores = [1, 2].map(
    (i) => (sent[i]!.body.push as { before: string }).before,
  );
  assert.deepEqual(befores, [shas[1], shas[0]]);
  assert.deepEqual(
    [sent[3]!.body.afterLogSeq, sent[4]!.body.afterLogSeq],
    [0, 4],
  );
  assert.deepEqual(run.err, [
    "The GitHub App is already reviewing this push, waiting for that review.",
    "reading",
  ]);
  const range = `${shas[0]!.slice(0, 7)}..${shas[2]!.slice(0, 7)}`;
  assert.ok(run.out.join("\n").includes(`acme/widgets · main · ${range}`));
});

test("a second request for a wider range is an error, not a third submit", async () => {
  const extend = refused("range_extend", { before: shas[0] });
  const run = await review([handshake(), extend, extend]);
  assert.equal(run.error?.code, "range_extend");
  assert.deepEqual(paths(), ["handshake", "reviews", "reviews"]);
});

test("a push that creates the branch asks the server nothing", async () => {
  const run = await review([], {
    range: { before: "0".repeat(40), after: shas[2] },
  });
  assert.deepEqual(run.out, ["No changes to review."]);
  assert.deepEqual(sent, []);
});

test("a push with no changed files is not submitted", async () => {
  const run = await review([handshake()], {
    range: { before: shas[2], after: shas[2] },
  });
  assert.deepEqual(run.out, ["No changes to review."]);
  assert.deepEqual(paths(), ["handshake"]);
});

test("a handshake the step cannot use stops before the submit", async () => {
  for (const [code, patch, flags] of [
    ["upgrade_required", { minClientSchema: 999 }, {}],
    ["server_too_old", { features: [] }, {}],
    [
      "remote_byok_required",
      { features: ["push", "push-byok"], byok: { policy: "require" } },
      {},
    ],
  ] as const) {
    const run = await review([handshake(patch)], flags);
    assert.equal(run.error?.code, code);
    assert.deepEqual(paths(), ["handshake"]);
  }
});

test("each answer to the submit ends the step its own way", async () => {
  for (const [reply, line] of [
    [[200, {}], "No changes to review."],
    [
      refused("not_initialized_skipped"),
      "refused: not_initialized_skipped The commit got a skipped check run.",
    ],
    [refused("not_default_branch"), "refused: not_default_branch"],
  ] as [Reply, string][]) {
    const run = await review([handshake(), reply]);
    assert.deepEqual(run.out, [line]);
    assert.deepEqual(paths(), ["handshake", "reviews"]);
  }
  for (const code of ["not_initialized", "something_else"]) {
    const run = await review([handshake(), refused(code)]);
    assert.equal(run.error?.code, code);
  }
  const big = await review([handshake({ limits: { maxBodyBytes: 1 } })]);
  assert.equal(big.error?.code, "payload_too_large");
});

test("a sync that ends without a result, or not at all", async () => {
  const merged = await review([
    handshake(),
    accepted,
    sync({
      status: "canceled",
      abort: { reason: "merged", message: "Merged." },
    }),
  ]);
  assert.deepEqual(merged.out, ["Merged. The result is on the dashboard."]);

  const failed = await review([
    handshake(),
    accepted,
    sync({ status: "failed", abort: { reason: "boom", message: "It broke." } }),
  ]);
  assert.equal(failed.error?.code, "boom");
  assert.equal(failed.error?.message, "It broke.");
  assert.equal(failed.error?.exitCode, EXIT_RUNTIME);

  const late = await review([handshake(), accepted, sync({})], {
    timeoutMinutes: 0,
  });
  assert.deepEqual(late.out, [
    `The review is still running on ${host}. The result will be on the dashboard.`,
  ]);

  const broken = await review([handshake(), accepted, refused("gone")]);
  assert.equal(broken.error?.code, "remote_sync_failed");
  assert.equal(broken.error?.message, "refused: gone");
});
