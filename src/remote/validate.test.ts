import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCompanionsPayload } from "./companions.ts";
import { MIN_CLIENT_SCHEMA, REMOTE_SCHEMA_VERSION } from "./schema.ts";
import {
  assertClientSchema,
  parseSchemaVersion,
  validateBranch,
  validateHandshakeRequest,
  validateRemotePath,
  validateRevisionFile,
  validateRevisionPayload,
  validateSubmitRequest,
  validateSyncRequest,
  validateSyncResponseStatus,
} from "./validate.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function file(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    path: "src/a.ts",
    previousPath: null,
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 0,
    patch: "x",
    ...over,
  };
}

function submit(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    requestId: "550e8400-e29b-41d4-a716-446655440000",
    repo: "o/r",
    branch: "main",
    revision: { files: [file()] },
    ...over,
  };
}

test("parseSchemaVersion accepts positive integers only", () => {
  assert.equal(parseSchemaVersion({ schemaVersion: 3 }), 3);
  for (const v of [0, -1, 1.5, "1", null, undefined, NaN]) {
    const r = parseSchemaVersion({ schemaVersion: v });
    assert.equal(typeof r, "string", `value ${String(v)}`);
    assert.match(r as string, /^schemaVersion:/);
  }
  assert.equal(typeof parseSchemaVersion({}), "string");
});

test("assertClientSchema enforces both bounds", () => {
  assert.equal(assertClientSchema(MIN_CLIENT_SCHEMA), null);
  assert.equal(assertClientSchema(REMOTE_SCHEMA_VERSION), null);
  assert.match(assertClientSchema(MIN_CLIENT_SCHEMA - 1) ?? "", /at least/);
  assert.match(assertClientSchema(REMOTE_SCHEMA_VERSION + 1) ?? "", /at most/);
});

test("validateBranch rejects empty, long and control characters", () => {
  assert.equal(validateBranch("branch", "feature/x"), null);
  assert.equal(validateBranch("branch", "a".repeat(255)), null);
  assert.match(validateBranch("branch", "") ?? "", /must not be empty/);
  assert.match(validateBranch("branch", "a".repeat(256)) ?? "", /too long/);
  for (const bad of ["a\nb", "a\rb", "a\0b"]) {
    assert.match(validateBranch("branch", bad) ?? "", /invalid characters/);
  }
});

test("validateRemotePath error paths", () => {
  const f = "p";
  assert.match(validateRemotePath(f, "") ?? "", /must not be empty/);
  assert.match(validateRemotePath(f, "a\\b") ?? "", /forward slashes/);
  assert.match(validateRemotePath(f, "a\0b") ?? "", /invalid characters/);
  for (const bad of ["/etc/passwd", "//host/x", "C:/x", "C:", "a/../b", ".."]) {
    assert.match(
      validateRemotePath(f, bad) ?? "",
      /inside the repository/,
      bad,
    );
  }
  assert.equal(validateRemotePath(f, "a/b..c/d.ts"), null);
});

test("validateRevisionFile rejects each malformed field", () => {
  const run = (f: unknown) => validateRevisionFile(f, 2, new Set());
  assert.match(run(null) ?? "", /files\[2\]: must be an object/);
  assert.match(run([]) ?? "", /must be an object/);
  assert.match(run(file({ path: 5 })) ?? "", /path: must be a string/);
  assert.match(run(file({ status: "weird" })) ?? "", /invalid status/);
  assert.match(run(file({ status: 1 })) ?? "", /invalid status/);
  assert.match(
    run(file({ previousPath: 5 })) ?? "",
    /previousPath: must be a string or null/,
  );
  assert.match(
    run(file({ previousPath: "../x" })) ?? "",
    /previousPath: must stay inside/,
  );
  assert.match(
    run(file({ status: "renamed", previousPath: null })) ?? "",
    /required for renamed/,
  );
  assert.match(
    run(file({ status: "renamed", previousPath: "" })) ?? "",
    /previousPath: must not be empty/,
  );
  assert.match(run(file({ binary: "no" })) ?? "", /binary: must be a boolean/);
  assert.match(run(file({ patch: null })) ?? "", /patch: must be a string/);
  assert.match(
    run(file({ binary: true, patch: "data" })) ?? "",
    /empty for binary/,
  );
  for (const key of ["additions", "deletions"]) {
    for (const v of [-1, 1.5, "1", undefined]) {
      assert.match(
        run(file({ [key]: v })) ?? "",
        new RegExp(`${key}: must be a non-negative integer`),
      );
    }
  }
});

test("validateRevisionFile accepts valid shapes and records paths", () => {
  const paths = new Set<string>();
  assert.equal(validateRevisionFile(file(), 0, paths), null);
  assert.ok(paths.has("src/a.ts"));
  assert.equal(
    validateRevisionFile(
      file({
        path: "new.ts",
        status: "renamed",
        previousPath: "old.ts",
      }),
      1,
      paths,
    ),
    null,
  );
  assert.equal(
    validateRevisionFile(
      file({ path: "img.png", binary: true, patch: "" }),
      2,
      paths,
    ),
    null,
  );
  // previousPath undefined is allowed for non-renamed files.
  assert.equal(
    validateRevisionFile(
      file({ path: "u.ts", previousPath: undefined }),
      3,
      paths,
    ),
    null,
  );
});

test("validateRevisionPayload rejects missing, empty and bad descriptions", () => {
  assert.match(validateRevisionPayload(undefined) ?? "", /revision: required/);
  assert.match(validateRevisionPayload([]) ?? "", /revision: required/);
  assert.match(validateRevisionPayload({}) ?? "", /at least one file/);
  assert.match(
    validateRevisionPayload({ files: [] }) ?? "",
    /at least one file/,
  );
  assert.match(
    validateRevisionPayload({ files: [file()], description: 5 }) ?? "",
    /description: must be a string/,
  );
  assert.match(
    validateRevisionPayload({
      files: [file()],
      description: "x".repeat(200_001),
    }) ?? "",
    /description: too long/,
  );
  assert.equal(
    validateRevisionPayload({
      files: [file()],
      description: "x".repeat(200_000),
    }),
    null,
  );
  assert.match(
    validateRevisionPayload({
      files: [file(), file({ path: "b.ts", status: "x" })],
    }) ?? "",
    /files\[1\]\.status/,
  );
});

test("validateHandshakeRequest error paths", () => {
  const ok = { schemaVersion: 1, clientVersion: "0.7.45", repo: "o/r" };
  assert.equal(validateHandshakeRequest(ok), null);
  assert.equal(validateHandshakeRequest(null), "body must be an object");
  assert.equal(validateHandshakeRequest([]), "body must be an object");
  assert.equal(validateHandshakeRequest("x"), "body must be an object");
  assert.match(
    validateHandshakeRequest({ ...ok, schemaVersion: "1" }) ?? "",
    /schemaVersion/,
  );
  assert.match(
    validateHandshakeRequest({ ...ok, schemaVersion: 99 }) ?? "",
    /at most/,
  );
  assert.match(
    validateHandshakeRequest({ ...ok, clientVersion: "" }) ?? "",
    /clientVersion: required/,
  );
  assert.match(
    validateHandshakeRequest({ ...ok, clientVersion: 1 }) ?? "",
    /clientVersion: required/,
  );
  assert.match(
    validateHandshakeRequest({ ...ok, repo: "norepo" }) ?? "",
    /repo: must be owner\/repo/,
  );
  assert.match(
    validateHandshakeRequest({ ...ok, repo: 5 }) ?? "",
    /repo: must be owner\/repo/,
  );
});

test("validateSubmitRequest top-level error paths", () => {
  assert.equal(validateSubmitRequest(submit()), null);
  assert.equal(validateSubmitRequest(null), "body must be an object");
  assert.match(
    validateSubmitRequest(submit({ schemaVersion: 0 })) ?? "",
    /schemaVersion/,
  );
  assert.match(
    validateSubmitRequest(submit({ schemaVersion: 2 })) ?? "",
    /at most/,
  );
  for (const id of [
    "nope",
    5,
    undefined,
    "550e8400-e29b-61d4-a716-446655440000",
  ]) {
    assert.match(
      validateSubmitRequest(submit({ requestId: id })) ?? "",
      /requestId: must be a UUID/,
    );
  }
  assert.match(
    validateSubmitRequest(submit({ repo: "" })) ?? "",
    /repo: required/,
  );
  assert.match(
    validateSubmitRequest(submit({ repo: 1 })) ?? "",
    /repo: required/,
  );
  assert.match(
    validateSubmitRequest(submit({ branch: "" })) ?? "",
    /branch: must not be empty/,
  );
  assert.match(
    validateSubmitRequest(submit({ branch: "a\nb" })) ?? "",
    /branch: invalid characters/,
  );
  assert.match(
    validateSubmitRequest(submit({ toBranch: 1 })) ?? "",
    /toBranch: must be a string/,
  );
  assert.match(
    validateSubmitRequest(submit({ fresh: "yes" })) ?? "",
    /fresh: must be a boolean/,
  );
  assert.equal(
    validateSubmitRequest(submit({ toBranch: "main", fresh: true })),
    null,
  );
  assert.match(
    validateSubmitRequest(submit({ revision: undefined })) ?? "",
    /revision: required/,
  );
});

test("validateSubmitRequest reports the first problem in part order", () => {
  const body = submit({
    schemaVersion: 2,
    requestId: "nope",
    repo: "",
    branch: 1,
    toBranch: 1,
    fresh: "yes",
    byok: "k",
    revision: undefined,
    companions: "x",
    push: "x",
    systemPromptAdd: 1,
    systemPromptOverride: 1,
    capabilities: [],
  });
  const steps: [string, unknown, string][] = [
    ["schemaVersion", 1, "schemaVersion: must be at most 1"],
    ["requestId", submit().requestId, "requestId: must be a UUID"],
    ["repo", "o/r", "repo: required"],
    ["branch", "main", "branch: must be a string"],
    ["toBranch", "main", "toBranch: must be a string"],
    ["fresh", true, "fresh: must be a boolean"],
    ["byok", undefined, "byok: must be an object"],
    ["revision", submit().revision, "revision: required"],
    ["companions", undefined, validateCompanionsPayload("x") ?? ""],
    ["push", undefined, "push: must be an object"],
    ["systemPromptAdd", "a", "systemPromptAdd: must be a string"],
    ["systemPromptOverride", "a", "systemPromptOverride: must be a string"],
    ["capabilities", undefined, "capabilities: must be an object"],
  ];
  for (const [field, fixed, message] of steps) {
    assert.equal(validateSubmitRequest(body), message);
    body[field] = fixed;
  }
  assert.equal(validateSubmitRequest(body), null);
});

test("validateSubmitRequest byok checks", () => {
  assert.equal(validateSubmitRequest(submit({ byok: { key: "sk-1" } })), null);
  assert.match(
    validateSubmitRequest(submit({ byok: "k" })) ?? "",
    /byok: must be an object/,
  );
  assert.match(
    validateSubmitRequest(submit({ byok: [] })) ?? "",
    /byok: must be an object/,
  );
  assert.match(
    validateSubmitRequest(submit({ byok: {} })) ?? "",
    /byok\.key: must be a non-empty/,
  );
  assert.match(
    validateSubmitRequest(submit({ byok: { key: "" } })) ?? "",
    /byok\.key: must be a non-empty/,
  );
  assert.match(
    validateSubmitRequest(submit({ byok: { key: "k".repeat(501) } })) ?? "",
    /byok\.key: too long/,
  );
  assert.equal(
    validateSubmitRequest(submit({ byok: { key: "k".repeat(500) } })),
    null,
  );
  for (const k of ["a\nb", "a\rb", "a\0b"]) {
    assert.match(
      validateSubmitRequest(submit({ byok: { key: k } })) ?? "",
      /byok\.key: invalid characters/,
    );
  }
});

test("validateSubmitRequest push checks", () => {
  const push = { before: SHA_A, after: SHA_B, ref: "refs/heads/main" };
  assert.equal(validateSubmitRequest(submit({ push })), null);
  assert.match(
    validateSubmitRequest(submit({ push: "x" })) ?? "",
    /push: must be an object/,
  );
  assert.match(
    validateSubmitRequest(submit({ push: { ...push, before: "abc" } })) ?? "",
    /push\.before: must be a full commit sha/,
  );
  assert.match(
    validateSubmitRequest(
      submit({ push: { ...push, after: SHA_A.toUpperCase() } }),
    ) ?? "",
    /push\.after/,
  );
  assert.match(
    validateSubmitRequest(submit({ push: { ...push, after: 1 } })) ?? "",
    /push\.after/,
  );
  assert.match(
    validateSubmitRequest(submit({ push: { ...push, ref: "main" } })) ?? "",
    /push\.ref: must be refs\/heads/,
  );
  assert.match(
    validateSubmitRequest(submit({ push: { ...push, ref: 5 } })) ?? "",
    /push\.ref: must be refs\/heads/,
  );
  assert.match(
    validateSubmitRequest(submit({ push: { ...push, ref: "refs/heads/" } })) ??
      "",
    /push\.ref: must not be empty/,
  );
  assert.match(
    validateSubmitRequest(
      submit({ push: { ...push, ref: "refs/heads/a\nb" } }),
    ) ?? "",
    /push\.ref: invalid characters/,
  );
});

test("validateSubmitRequest system prompt limits", () => {
  for (const field of ["systemPromptAdd", "systemPromptOverride"]) {
    assert.equal(
      validateSubmitRequest(submit({ [field]: "x".repeat(200_000) })),
      null,
    );
    assert.match(
      validateSubmitRequest(submit({ [field]: "x".repeat(200_001) })) ?? "",
      new RegExp(`${field}: too long`),
    );
    assert.match(
      validateSubmitRequest(submit({ [field]: 1 })) ?? "",
      new RegExp(`${field}: must be a string`),
    );
  }
});

test("validateSubmitRequest capabilities checks", () => {
  assert.equal(validateSubmitRequest(submit({ capabilities: {} })), null);
  assert.match(
    validateSubmitRequest(submit({ capabilities: [] })) ?? "",
    /capabilities: must be an object/,
  );
  assert.match(
    validateSubmitRequest(submit({ capabilities: { tools: "x" } })) ?? "",
    /capabilities\.tools: must be an array/,
  );
  assert.match(
    validateSubmitRequest(submit({ capabilities: { tools: [1] } })) ?? "",
    /tools\[0\]: must be an object/,
  );
  assert.match(
    validateSubmitRequest(submit({ capabilities: { tools: [{}] } })) ?? "",
    /tools\[0\]\.name: required/,
  );
  assert.match(
    validateSubmitRequest(
      submit({ capabilities: { tools: [{ name: "" }] } }),
    ) ?? "",
    /tools\[0\]\.name: required/,
  );
  assert.match(
    validateSubmitRequest(
      submit({
        capabilities: { tools: [{ name: "codegraph-query", version: 2 }] },
      }),
    ) ?? "",
    /tools\[0\]\.version: must be a string/,
  );
  // Unknown tools are ignored, even with a malformed version.
  assert.equal(
    validateSubmitRequest(
      submit({
        capabilities: { tools: [{ name: "future-tool", version: 2 }] },
      }),
    ),
    null,
  );
  assert.equal(
    validateSubmitRequest(
      submit({
        capabilities: { tools: [{ name: "codegraph-query", version: "1" }] },
      }),
    ),
    null,
  );
});

test("validateSyncRequest error paths", () => {
  const ok = { schemaVersion: 1, afterLogSeq: 0 };
  assert.equal(validateSyncRequest(ok), null);
  assert.equal(validateSyncRequest(undefined), "body must be an object");
  assert.match(
    validateSyncRequest({ ...ok, schemaVersion: -1 }) ?? "",
    /schemaVersion/,
  );
  assert.match(
    validateSyncRequest({ ...ok, schemaVersion: 2 }) ?? "",
    /at most/,
  );
  for (const v of [-1, 1.5, "0", undefined, null]) {
    assert.match(
      validateSyncRequest({ ...ok, afterLogSeq: v }) ?? "",
      /afterLogSeq: must be a non-negative integer/,
    );
  }
  assert.match(
    validateSyncRequest({ ...ok, toolResults: {} }) ?? "",
    /toolResults: must be an array/,
  );
  assert.match(
    validateSyncRequest({ ...ok, toolResults: [1] }) ?? "",
    /toolResults\[0\]: must be an object/,
  );
  assert.match(
    validateSyncRequest({ ...ok, toolResults: [{}] }) ?? "",
    /callId: required/,
  );
  assert.match(
    validateSyncRequest({ ...ok, toolResults: [{ callId: "" }] }) ?? "",
    /callId: required/,
  );
  assert.match(
    validateSyncRequest({ ...ok, toolResults: [{ callId: "c", output: 1 }] }) ??
      "",
    /output: must be a string/,
  );
  assert.match(
    validateSyncRequest({ ...ok, toolResults: [{ callId: "c", error: {} }] }) ??
      "",
    /error: must be a string/,
  );
  assert.match(
    validateSyncRequest({
      ...ok,
      toolResults: [
        { callId: "a", output: "o" },
        { callId: "b", error: 2 },
      ],
    }) ?? "",
    /toolResults\[1\]\.error/,
  );
  assert.equal(
    validateSyncRequest({
      ...ok,
      afterLogSeq: 7,
      toolResults: [
        { callId: "a", output: "o" },
        { callId: "b", error: "e" },
        { callId: "c" },
      ],
    }),
    null,
  );
});

test("validateSyncResponseStatus accepts only known statuses", () => {
  for (const s of ["queued", "running", "done", "failed", "canceled"]) {
    assert.equal(validateSyncResponseStatus(s), null);
  }
  assert.match(
    validateSyncResponseStatus("cancelled") ?? "",
    /unexpected value/,
  );
  assert.match(validateSyncResponseStatus("") ?? "", /unexpected value/);
  assert.match(validateSyncResponseStatus(undefined) ?? "", /status: required/);
  assert.match(validateSyncResponseStatus(1) ?? "", /status: required/);
});
