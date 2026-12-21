/** The one gate for enterprise modules.
 *
 * A module is open only while the license state lists it. With no license, a
 * file that cannot be used, a start still ahead or a license that fell back to
 * free, the list is empty, so a module does not register and the core runs as
 * if it did not exist. Nothing here stops a review, and nothing here asks the
 * free product to buy anything. */
import type { LicenseState } from "./state.ts";

/** True when the state opens the module. A missing state opens nothing. */
export function requireModule(
  state: LicenseState | undefined,
  name: string,
): boolean {
  return state?.modules.includes(name) === true;
}

export type ModuleHooks = {
  /** Runs once when the module opens. */
  register: () => void;
  /** Runs once when a module that was open closes again. */
  unregister?: () => void;
};

export type ModuleRegistry = {
  declare(name: string, hooks: ModuleHooks): void;
  /** Opens what the state lists and closes what it no longer lists. A hook
   * that throws is skipped: one module cannot take the others down. */
  sync(state: LicenseState | undefined): void;
  /** The names that are registered now. */
  open(): string[];
};

export function createModuleRegistry(): ModuleRegistry {
  const declared = new Map<string, ModuleHooks>();
  const registered = new Set<string>();
  return {
    declare(name, hooks) {
      declared.set(name, hooks);
    },
    sync(state) {
      for (const [name, hooks] of declared) {
        const wanted = requireModule(state, name);
        const has = registered.has(name);
        try {
          if (wanted && !has) {
            hooks.register();
            registered.add(name);
          } else if (!wanted && has) {
            // Still tracked if the hook throws, so the next sync tries again.
            hooks.unregister?.();
            registered.delete(name);
          }
        } catch {
          // The module stays as it was. Reviews do not depend on it.
        }
      }
    },
    open: () => [...registered].sort(),
  };
}
