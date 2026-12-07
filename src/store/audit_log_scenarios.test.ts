/** The audit log, tried end to end on a real app database: every kind of
 * action leaves a row with who and when, a secret never reaches it, a page
 * of it reads back newest first with its filters, and a row can neither be
 * changed nor removed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, getAppDb, openAppDb } from "./app_db.ts";
import { AUDIT_KINDS, insertAudit, listAudit } from "./audit.ts";
import { audit, settingChanges, inAuditScope } from "../services/audit.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";

isolateTestFile();

async function withTempDb(fn: () => Promise<void>): Promise<void> {
  const original = getEnv("CM_APP_DB");
  const dir = tempDirSync();
  try {
    setEnv("CM_APP_DB", `${dir}/app.db`);
    await openAppDb();
    await fn();
  } finally {
    try {
      await closeAppDb();
    } finally {
      if (original === undefined) deleteEnv("CM_APP_DB");
      else setEnv("CM_APP_DB", original);
      await removePath(dir, { recursive: true }).catch(() => {});
    }
  }
}

test("every kind of action leaves a row with who, when and what", async () => {
  await withTempDb(async () => {
    AUDIT_KINDS.forEach((kind, i) => {
      insertAudit({
        actor: `user-${i}`,
        kind,
        summary: `did ${kind}`,
        target: `repo-${i}`,
        at: `2027-03-01T00:00:0${i}.000Z`,
      });
    });
    const { items, total } = listAudit({}, 50, 0);
    assert.equal(total, AUDIT_KINDS.length);
    assert.deepEqual(items.map((r) => r.kind).sort(), [...AUDIT_KINDS].sort());
    for (const row of items) {
      assert.ok(row.actor.startsWith("user-"));
      assert.ok(row.at.startsWith("2027-03-01"));
      assert.equal(row.summary, `did ${row.kind}`);
    }
  });
});

test("a request records its signed-in person, and a secret's value is never kept", async () => {
  await withTempDb(async () => {
    inAuditScope(() => {
      audit("settings", "Changed settings", {
        actor: "alice",
        changes: settingChanges(
          { reviewLimit: 3, githubToken: "ghp_old_secret" },
          { reviewLimit: 5, githubToken: "ghp_new_secret" },
        ),
      });
    });
    const { items } = listAudit({}, 10, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.actor, "alice");
    const raw = JSON.stringify(items[0]);
    assert.ok(!raw.includes("ghp_old_secret"));
    assert.ok(!raw.includes("ghp_new_secret"));
    assert.ok(items[0]?.changes.some((c) => c.setting === "reviewLimit"));
  });
});

test("the log reads back newest first, filtered by kind and by person", async () => {
  await withTempDb(async () => {
    insertAudit({
      actor: "a",
      kind: "repo",
      summary: "one",
      at: "2027-03-01T01:00:00Z",
    });
    insertAudit({
      actor: "b",
      kind: "token",
      summary: "two",
      at: "2027-03-01T02:00:00Z",
    });
    insertAudit({
      actor: "a",
      kind: "token",
      summary: "three",
      at: "2027-03-01T03:00:00Z",
    });
    assert.deepEqual(
      listAudit({}, 10, 0).items.map((r) => r.summary),
      ["three", "two", "one"],
    );
    assert.equal(listAudit({ kind: "token" }, 10, 0).total, 2);
    assert.equal(listAudit({ actor: "a" }, 10, 0).total, 2);
    assert.equal(listAudit({ kind: "token", actor: "a" }, 10, 0).total, 1);
    const page = listAudit({}, 1, 1);
    assert.equal(page.total, 3);
    assert.equal(page.items[0]?.summary, "two");
  });
});

test("a row cannot be changed", async () => {
  await withTempDb(async () => {
    insertAudit({ actor: "a", kind: "repo", summary: "added repo" });
    const db = getAppDb();
    assert.throws(
      () => db.prepare(`UPDATE audit_log SET actor = 'mallory'`).run(),
      /cannot be changed/,
    );
    assert.throws(
      () => db.prepare(`UPDATE audit_log SET summary = 'nothing'`).run(),
      /cannot be changed/,
    );
    const row = listAudit({}, 10, 0).items[0];
    assert.equal(row?.actor, "a");
    assert.equal(row?.summary, "added repo");
  });
});

test("a row cannot be removed, one by one or all at once", async () => {
  await withTempDb(async () => {
    insertAudit({ actor: "a", kind: "repo", summary: "one" });
    insertAudit({ actor: "a", kind: "repo", summary: "two" });
    const db = getAppDb();
    assert.throws(
      () => db.prepare(`DELETE FROM audit_log WHERE id = 1`).run(),
      /cannot be removed/,
    );
    assert.throws(
      () => db.prepare(`DELETE FROM audit_log`).run(),
      /cannot be removed/,
    );
    assert.equal(listAudit({}, 10, 0).total, 2);
  });
});

test("a row cannot be rewritten by an insert under its id", async () => {
  await withTempDb(async () => {
    insertAudit({ actor: "a", kind: "repo", summary: "added repo" });
    const db = getAppDb();
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT OR REPLACE INTO audit_log (id, at, actor, kind, summary)
             VALUES (1, '2027-01-01T00:00:00.000Z', 'mallory', 'repo', 'nothing')`,
          )
          .run(),
      /cannot be replaced/,
    );
    assert.throws(
      () =>
        db
          .prepare(
            `REPLACE INTO audit_log (id, at, actor, kind, summary)
             VALUES (1, '2027-01-01T00:00:00.000Z', 'mallory', 'repo', 'nothing')`,
          )
          .run(),
      /cannot be replaced/,
    );
    const rows = listAudit({}, 10, 0);
    assert.equal(rows.total, 1);
    assert.equal(rows.items[0]?.actor, "a");
    assert.equal(rows.items[0]?.summary, "added repo");
  });
});

test("the log keeps growing after a failed change", async () => {
  await withTempDb(async () => {
    insertAudit({ actor: "a", kind: "repo", summary: "one" });
    assert.throws(() => getAppDb().prepare(`DELETE FROM audit_log`).run());
    insertAudit({ actor: "a", kind: "repo", summary: "two" });
    assert.equal(listAudit({}, 10, 0).total, 2);
  });
});
