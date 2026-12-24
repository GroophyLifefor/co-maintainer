import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDirSync } from "../src/testing/runtime.ts";
import { githubReleases } from "./github_release.ts";
import { githubRefs } from "./tag_release.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

type Answer = number | "hang" | "down" | { status: number; body: unknown };

/** A fetch that gives the answers in order and records what it was asked. */
function fakeFetch(answers: Answer[]) {
  const calls: string[] = [];
  const fake = ((url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.replace(/^.*\/repos\/o\/r/, "")}`);
    const answer = answers.shift();
    assert.ok(answer !== undefined, `unexpected ${calls.at(-1)}`);
    if (answer === "down") return Promise.reject(new Error("ECONNRESET"));
    if (answer === "hang") {
      return new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () =>
          reject(new Error("abort")),
        );
      });
    }
    const { status, body } =
      typeof answer === "number" ? { status: answer, body: {} } : answer;
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  const options = {
    repo: "o/r",
    token: "t",
    fetch: fake,
    limitMs: 20,
    pauseMs: 1,
  };
  return { calls, options };
}

const ref = (sha: string) => ({ status: 200, body: { object: { sha } } });

test("one request lists every tag, however many there are", async () => {
  for (const count of [100, 250]) {
    const body = Array.from({ length: count }, (_, i) => ({
      ref: `refs/tags/v0.0.${i}`,
      object: { sha: A },
    }));
    const { calls, options } = fakeFetch([{ status: 200, body }]);
    const tags = await githubRefs(options).list();
    assert.equal(tags.length, count);
    assert.equal(tags.at(-1)!.name, `v0.0.${count - 1}`);
    assert.deepEqual(calls, ["GET /git/matching-refs/tags/v"]);
  }
});

test("a timeout, a network error, a 429 and a 5xx are tried three times", async () => {
  for (const [answer, cause] of [
    ["hang", /no answer within/],
    ["down", /ECONNRESET/],
    [429, /429/],
    [503, /503/],
  ] as const) {
    const { calls, options } = fakeFetch([answer, answer, answer]);
    await assert.rejects(githubRefs(options).list(), (error: Error) => {
      assert.match(
        error.message,
        /^GitHub GET \/git\/matching-refs\/tags\/v failed: /,
      );
      assert.match(error.message, cause);
      return true;
    });
    assert.equal(calls.length, 3);
  }
});

test("a 502 followed by a 200 succeeds", async () => {
  const { calls, options } = fakeFetch([502, 200]);
  assert.equal(await githubReleases(options).exists("v1.0.0"), true);
  assert.equal(calls.length, 2);
});

test("a 404 and a 422 are not retried", async () => {
  for (const status of [404, 422]) {
    const tag = fakeFetch([status]);
    await assert.rejects(githubRefs(tag.options).create("v1.0.0", A));
    assert.equal(tag.calls.length, 1);
    const release = fakeFetch([status]);
    await assert.rejects(
      githubReleases(release.options).create("v1.0.0", "v1.0.0", "notes"),
    );
    assert.equal(release.calls.length, 1);
  }
});

test("a retried write that had already reached GitHub counts as done", async () => {
  const created = fakeFetch(["hang", 422, ref(A)]);
  await githubRefs(created.options).create("v1.0.0", A);
  assert.equal(created.calls.at(-1), "GET /git/ref/tags/v1.0.0");

  const lastLost = fakeFetch([502, 502, "hang", ref(A)]);
  await githubRefs(lastLost.options).move("v1", A);

  const release = fakeFetch([502, 422, 200]);
  await githubReleases(release.options).create("v1.0.0", "v1.0.0", "notes");
  assert.equal(release.calls.at(-1), "GET /releases/tags/v1.0.0");
});

test("a retried write fails when the result is not as planned", async () => {
  const tag = fakeFetch([502, 422, ref(B)]);
  await assert.rejects(
    githubRefs(tag.options).create("v1.0.0", A),
    /POST \/git\/refs failed: 422/,
  );
  const release = fakeFetch([502, 422, 404]);
  await assert.rejects(
    githubReleases(release.options).create("v1.0.0", "v1.0.0", "notes"),
    /POST \/releases failed: 422/,
  );
});

test("both scripts give up on a GitHub that never answers and exit non-zero", (t) => {
  const dir = tempDirSync();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ version: "0.5.1" }),
  );
  writeFileSync(join(dir, "CHANGELOG.md"), "## [0.5.1]\n\n- x\n");
  // Every request hangs, and the script's own waits run a thousand times faster.
  writeFileSync(
    join(dir, "hang.mjs"),
    `const real = setTimeout;
globalThis.setTimeout = (fn, ms) => real(fn, ms / 1000);
globalThis.fetch = (url, init) => {
  console.error("asked " + init.method);
  return new Promise((_, reject) =>
    init.signal.addEventListener("abort", () => reject(new Error("abort"))));
};
`,
  );
  for (const [script, path] of [
    ["tag_release.ts", "/git/matching-refs/tags/v"],
    ["github_release.ts", "/releases/tags/v0.5.1"],
  ] as const) {
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(join(dir, "hang.mjs")).href,
        fileURLToPath(new URL(script, import.meta.url)),
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          PATH: process.env.PATH ?? "",
          SYSTEMROOT: process.env.SYSTEMROOT ?? "",
          GITHUB_REPOSITORY: "o/r",
          GITHUB_SHA: A,
          GITHUB_TOKEN: "t",
        },
      },
    );
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stderr.match(/asked GET/g)?.length, 3);
    assert.ok(
      run.stderr.includes(
        `GitHub GET ${path} failed: no answer within 30 seconds`,
      ),
      run.stderr,
    );
  }
});
