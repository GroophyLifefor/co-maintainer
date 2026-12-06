import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { loadPg, PG_MISSING_MESSAGE, PgMissingError } from "./load_pg.ts";

test("a missing pg gives one clear error", async () => {
  const missing = Object.assign(new Error("Cannot find package 'pg'"), {
    code: "ERR_MODULE_NOT_FOUND",
  });
  await assert.rejects(
    loadPg(async () => {
      throw missing;
    }),
    (error: unknown) =>
      error instanceof PgMissingError &&
      error.message === PG_MISSING_MESSAGE &&
      error.cause === missing,
  );
});

test("a missing dependency of an installed pg keeps its own error", async () => {
  const inner = Object.assign(new Error("Cannot find module 'pg-types'"), {
    code: "MODULE_NOT_FOUND",
  });
  await assert.rejects(
    loadPg(async () => {
      throw inner;
    }),
    (error: unknown) => error === inner,
  );
});

test("another load failure is not hidden as a missing pg", async () => {
  const broken = new Error("syntax error in pg");
  await assert.rejects(
    loadPg(async () => {
      throw broken;
    }),
    (error: unknown) => error === broken,
  );
});

test("a module with no Pool is treated as missing", async () => {
  await assert.rejects(
    loadPg(async () => ({})),
    PgMissingError,
  );
});

test("Pool is found on the default export of a CommonJS pg", async () => {
  class Pool {}
  const mod = await loadPg(async () => ({ default: { Pool } }));
  assert.equal(mod.Pool, Pool as unknown as typeof mod.Pool);
});

const PG_INSTALLED = (() => {
  try {
    createRequire(import.meta.url).resolve("pg");
    return true;
  } catch {
    return false;
  }
})();

test(
  "the real import fails cleanly when pg is not installed",
  {
    skip: PG_INSTALLED ? "pg is installed, as in the enterprise image" : false,
  },
  async () => {
    await assert.rejects(loadPg(), PgMissingError);
  },
);

test(
  "the real import loads pg when it is installed",
  {
    skip: PG_INSTALLED ? false : "pg is not installed, as in the free package",
  },
  async () => {
    const mod = await loadPg();
    assert.equal(typeof mod.Pool, "function");
  },
);
