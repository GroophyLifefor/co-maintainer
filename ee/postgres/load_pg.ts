/** Loads the `pg` driver on demand. `pg` is an optional peer dependency: the
 * free npm package never installs it, and the enterprise container image does.
 * Nothing outside `ee/` may import this module, and nothing may import `pg`
 * statically, so a machine without it opens the free product normally. */

/** The part of `pg` the enterprise store needs. Kept small on purpose, so the
 * build does not depend on `@types/pg`. */
export type PgModule = {
  Pool: new (config: { connectionString: string }) => {
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
    end(): Promise<void>;
  };
};

export const PG_MISSING_MESSAGE =
  "PostgreSQL support needs the pg package, which is not installed. " +
  "Run `npm install pg` next to co-maintainer, or use the enterprise container image, which includes it.";

export class PgMissingError extends Error {
  override name = "PgMissingError";
  constructor(options?: { cause?: unknown }) {
    super(PG_MISSING_MESSAGE, options);
  }
}

type Importer = (specifier: string) => Promise<unknown>;

/** The one literal `pg` import under `ee/`. The boundary test allows it by
 * file name, every other non-`node:` specifier still fails. `pg` has no types
 * here on purpose, so the type check is skipped on this line. */
// @ts-ignore pg is an optional peer without types
const importPg: Importer = () => import("pg");

/** `importer` is a test seam. */
export async function loadPg(importer: Importer = importPg): Promise<PgModule> {
  let loaded: unknown;
  try {
    loaded = await importer("pg");
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const message = String(
      (error as { message?: unknown } | null)?.message ?? "",
    );
    const isMissingCode =
      code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
    // Only wrap when pg itself is the missing specifier. A dependency of an
    // installed pg that fails to resolve keeps its own error and cause.
    if (isMissingCode && /(['"])pg\1/.test(message)) {
      throw new PgMissingError({ cause: error });
    }
    throw error;
  }
  const mod = loaded as { default?: PgModule } & Partial<PgModule>;
  const pool = mod.Pool ?? mod.default?.Pool;
  if (!pool) throw new PgMissingError();
  return { Pool: pool };
}
