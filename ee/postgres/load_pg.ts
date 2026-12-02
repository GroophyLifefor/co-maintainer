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

/** `importer` is a test seam. The specifier is a variable so the type checker
 * does not demand `pg` to resolve and bundlers do not pull it in. */
export async function loadPg(
  importer: Importer = (specifier) => import(specifier),
): Promise<PgModule> {
  let loaded: unknown;
  try {
    loaded = await importer("pg");
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw new PgMissingError({ cause: error });
    }
    throw error;
  }
  const mod = loaded as { default?: PgModule } & Partial<PgModule>;
  const pool = mod.Pool ?? mod.default?.Pool;
  if (!pool) throw new PgMissingError();
  return { Pool: pool };
}
