/** What `queuePush` answers and writes, step by step: the outcome and every
 * row of the database after each call. The expected values are in
 * `queue_push.expected.json`. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import {
  activateRepo,
  markKnowledgeBuilt,
  updateRepoSettings,
} from "../store/repos.ts";
import { setJobStatus } from "../store/jobs.ts";
import { setReviewStatus } from "../store/reviews.ts";
import { writeUserConfig } from "../config.ts";
import { queuePush, type PushRequest } from "./push_review.ts";
import { getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

const EXPECTED = new URL("./queue_push.expected.json", import.meta.url);
const REPO = "acme/widgets";
const [A, B, C, D] = ["1", "2", "3", "4"].map((n) => n.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const REVISION = {
  files: [],
  title: "",
  description: "sent by the client",
  baseLabel: "main",
  producer: "remote" as const,
};

function push(
  before: string,
  after: string,
  more: Partial<PushRequest> = {},
): PushRequest {
  return {
    repo: REPO,
    before,
    after,
    ref: "refs/heads/main",
    source: "ci",
    ...more,
  };
}

/** Every row of every table, with ids and times replaced by their order of
 * appearance or a fixed word. */
function rows(ids: Map<string, string>): unknown {
  const db = getAppDb();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as { name: string }[];
  const all: Record<string, unknown> = {};
  for (const { name } of tables) {
    const found = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
    if (found.length) all[name] = found;
  }
  return JSON.parse(
    JSON.stringify(all)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f-]{17}/g, (id) => {
        if (!ids.has(id)) ids.set(id, `id-${ids.size + 1}`);
        return ids.get(id)!;
      })
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time"),
  );
}

type Step = (call: (name: string, req: PushRequest) => void) => void;

async function scenario(app: boolean, step: Step): Promise<unknown[]> {
  const original = [getEnv("CM_APP_DB"), getEnv("CM_CONFIG_PATH")];
  const seen: unknown[] = [];
  const ids = new Map<string, string>();
  try {
    setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
    setEnv("CM_CONFIG_PATH", `${tempDirSync()}/config.json`);
    await openAppDb();
    await writeUserConfig({
      ai: "openrouter",
      token: "key",
      lowModel: "fake/low",
      highModel: "fake/high",
      ...(app
        ? {
            githubAppId: "1",
            githubAppPrivateKey: generateKeyPairSync("rsa", {
              modulusLength: 2048,
              privateKeyEncoding: { type: "pkcs8", format: "pem" },
              publicKeyEncoding: { type: "spki", format: "pem" },
            }).privateKey,
          }
        : {}),
    });
    activateRepo(REPO, (app ? 1 : null) as number);
    step((name, req) => {
      let outcome: unknown;
      try {
        outcome = queuePush(req);
      } catch (error) {
        outcome = { threw: (error as Error).message };
      }
      // The rows first, so ids are numbered in the order they were written.
      const written = rows(ids);
      const answer = JSON.stringify(outcome).replace(
        /[0-9a-f]{8}-[0-9a-f-]{27}/g,
        (id) => ids.get(id) ?? "unknown-id",
      );
      seen.push({ name, outcome: JSON.parse(answer), rows: written });
    });
    return seen;
  } finally {
    try {
      await closeAppDb();
    } finally {
      setEnv("CM_APP_DB", original[0] ?? "");
      setEnv("CM_CONFIG_PATH", original[1] ?? "");
    }
  }
}

function jobId(afterSha: string): string {
  return (
    getAppDb()
      .prepare("SELECT id FROM jobs WHERE queue_key = ?")
      .get(`push:${REPO}:${afterSha}`) as { id: string }
  ).id;
}

function reviewId(afterSha: string): string {
  return (
    getAppDb()
      .prepare("SELECT id FROM reviews WHERE job_id = ?")
      .get(jobId(afterSha)) as { id: string }
  ).id;
}

const SCENARIOS: Record<string, [boolean, Step]> = {
  "inactive repository and new branch": [
    false,
    (call) => {
      call("unknown repository", push(A, B, { repo: "acme/other" }));
      call("new branch", push("0".repeat(40), B));
      getAppDb().exec("UPDATE repos SET active = 0");
      call("inactive", push("0".repeat(40), B));
    },
  ],
  "no knowledge, no App": [
    false,
    (call) => {
      call("first", push(A, B));
      call("again", push(A, B, { source: "app" }));
    },
  ],
  "no knowledge, App": [
    true,
    (call) => {
      call("first", push(A, B));
      call("again", push(A, B, { source: "app" }));
      markKnowledgeBuilt(REPO, "abc");
      call("after the knowledge is built", push(A, B));
    },
  ],
  "existing job": [
    true,
    (call) => {
      markKnowledgeBuilt(REPO, "abc");
      call("queued by CI", push(A, B, { deliveryId: "d-1" }));
      call("App joins a queued review", push(A, B, { source: "app" }));
      call("CI attaches", push(A, B));
      call("queued by CI", push(B, C));
      setReviewStatus(reviewId(C), "done");
      call("CI attaches to a done review", push(B, C));
      call("App joins a done review", push(B, C, { source: "app" }));
      call("App reports again", push(B, C, { source: "app" }));
    },
  ],
  "separate reviews": [
    false,
    (call) => {
      markKnowledgeBuilt(REPO, "abc");
      call("client diff", push(A, B, { revision: REVISION }));
      call("other branch", push(B, C, { ref: "refs/heads/next" }));
    },
  ],
  "cancel-and-merge, no App": [
    false,
    (call) => {
      markKnowledgeBuilt(REPO, "abc");
      updateRepoSettings(REPO, { watch_push_mode: "cancel-and-merge" });
      call("first", push(A, B, { revision: REVISION }));
      call("narrow diff", push(B, C, { revision: REVISION }));
      call("wide diff", push(A, C, { revision: REVISION }));
      setJobStatus(jobId(C), "running");
      call("folds a running push", push(C, D));
    },
  ],
  "cancel-and-merge, App": [
    true,
    (call) => {
      markKnowledgeBuilt(REPO, "abc");
      updateRepoSettings(REPO, { watch_push_mode: "cancel-and-merge" });
      call("first", push(A, B));
      call("merged diff is dropped", push(B, C, { revision: REVISION }));
    },
  ],
  "a failed write leaves nothing behind": [
    false,
    (call) => {
      markKnowledgeBuilt(REPO, "abc");
      updateRepoSettings(REPO, { watch_push_mode: "cancel-and-merge" });
      call("first", push(A, B, { revision: REVISION }));
      // punctuation: code, the SQL of a trigger that fails the job insert
      getAppDb().exec(
        "CREATE TRIGGER no_jobs BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'no jobs'); END",
      );
      call("job insert fails", push(A, C, { revision: REVISION }));
    },
  ],
};

test("queuePush answers and writes the same, step by step", async () => {
  const seen: Record<string, unknown> = {};
  for (const [name, [app, step]] of Object.entries(SCENARIOS)) {
    seen[name] = await scenario(app, step);
  }
  if (getEnv("CM_WRITE_EXPECTED")) {
    writeFileSync(EXPECTED, `${JSON.stringify(seen, null, 2)}\n`);
  }
  assert.deepEqual(seen, JSON.parse(readFileSync(EXPECTED, "utf8")));
});
