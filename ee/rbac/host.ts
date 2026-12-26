/** What the `rbac` module needs from the product it runs in: the open
 * database, the GitHub account allowed to sign in and the clock. Code under
 * ee/ imports nothing outside ee/, so the product hands these over once, when
 * its database module loads (`src/store/app_db.ts`). */

/** The part of a database this module uses, so both `node:sqlite` and the
 * product's own wrapper over it fit. */
export type RbacDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    // oxlint-disable-next-line no-explicit-any
    get(...params: any[]): unknown;
    // oxlint-disable-next-line no-explicit-any
    all(...params: any[]): unknown[];
    // oxlint-disable-next-line no-explicit-any
    run(...params: any[]): unknown;
  };
};

export type RbacHost = {
  /** The open database. Throws when it is not open. */
  db(): RbacDb;
  /** The GitHub login allowed to sign in, if one is set. */
  allowedUser(): string | undefined;
  /** The timestamp stored rows carry, ISO 8601 UTC. */
  now(): string;
};

let host: RbacHost | undefined;

export function bindRbacHost(next: RbacHost): void {
  host = next;
}

export function rbacHost(): RbacHost {
  if (!host) throw new Error("the rbac module has no database bound");
  return host;
}
