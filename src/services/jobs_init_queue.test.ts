/** Init jobs in the queue: a limit of their own, reviews ahead of them, the
 * most active repository first, and their place on the Activity page. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getJob, listJobs, setJobStatus } from "../store/jobs.ts";
import { activateRepo } from "../store/repos.ts";
import { type PageGet, withDashboard } from "../testing/dashboard_pages.ts";
import { deleteEnv, getEnv, setEnv } from "../testing/runtime.ts";
import { claimNextEligible, enqueue, registerHandler } from "./jobs.ts";
import { enqueueSetup } from "./setup.ts";

registerHandler("init", { run: async () => {} });
registerHandler("review", { run: async () => {} });

function queueInits(activity: number[]): void {
  activity.forEach((pulls, i) => {
    enqueueSetup(`acme/repo-${i}`, "init", {}, pulls);
  });
}

/** Starts what may start now and returns it. */
function claimAll(): string[] {
  const started: string[] = [];
  for (let job = claimNextEligible(); job; job = claimNextEligible()) {
    started.push(job.repo);
  }
  return started;
}

async function withLimit(
  value: string | undefined,
  fn: (get: PageGet) => Promise<void>,
): Promise<void> {
  const original = getEnv("CM_INIT_CONCURRENCY");
  if (value === undefined) deleteEnv("CM_INIT_CONCURRENCY");
  else setEnv("CM_INIT_CONCURRENCY", value);
  try {
    await withDashboard(fn);
  } finally {
    if (original === undefined) deleteEnv("CM_INIT_CONCURRENCY");
    else setEnv("CM_INIT_CONCURRENCY", original);
  }
}

for (const [value, limit] of [
  [undefined, 2],
  ["3", 3],
  ["0", 2],
  ["many", 2],
] as const) {
  test(`with CM_INIT_CONCURRENCY ${value ?? "unset"}, at most ${limit} inits run at once`, async () => {
    await withLimit(value, async () => {
      queueInits([0, 0, 0, 0, 0]);
      let started = 0;
      let done = 0;
      while (done < 5) {
        started += claimAll().length;
        const running = listJobs({ status: "running" });
        assert.equal(running.length, Math.min(limit, 5 - done));
        setJobStatus(running[0]!.id, "done");
        done++;
      }
      assert.equal(started, 5);
    });
  });
}

test("a review queued after 5 inits starts before the next init", async () => {
  await withLimit(undefined, async () => {
    activateRepo("acme/widgets", 1);
    queueInits([5, 4, 3, 2, 1]);
    const { id } = enqueue({
      type: "review",
      repo: "acme/widgets",
      prNumber: 7,
    });
    assert.equal(claimNextEligible()?.id, id);
    assert.equal(getJob(id)?.status, "running");
    assert.equal(claimNextEligible()?.type, "init");
  });
});

test("inits start the most active repository first, then the oldest", async () => {
  await withLimit("9", async () => {
    queueInits([1, 12, 0, 12, 30]);
    enqueueSetup("acme/unknown", "init");
    assert.deepEqual(claimAll(), [
      "acme/repo-4",
      "acme/repo-1",
      "acme/repo-3",
      "acme/repo-0",
      "acme/repo-2",
      "acme/unknown",
    ]);
  });
});

test("the Activity page lists queued inits with their position", async () => {
  await withLimit(undefined, async (get) => {
    queueInits([1, 9, 5]);
    const { html } = await get("/activity");
    const start = html.indexOf("<h2>Queued setups</h2>");
    assert.ok(start >= 0, "no queued setups card");
    const card = html.slice(start, html.indexOf("</table>", start));
    const found = [
      ...card.matchAll(/>(\d+)<\/td>[\s\S]*?>(acme\/repo-\d)<\/a>/g),
    ].map((match) => `${match[1]} ${match[2]}`);
    assert.deepEqual(found, [
      "1 acme/repo-1",
      "2 acme/repo-2",
      "3 acme/repo-0",
    ]);
  });
});
