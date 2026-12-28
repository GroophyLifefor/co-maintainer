/** The OAuth provider ids and labels, in a leaf module.
 *
 * `registry.ts` and `sign-in-with-chatgpt.ts` both need these strings. They
 * live here, with no imports, so neither side has to import the other for
 * them. */
export const SIWC_PROVIDER = "sign-in-with-chatgpt";
export const SIWC_LABEL = "Sign in with ChatGPT";
/** The alias users may type instead of the full provider id. */
export const SIWC_ALIAS = "siwc";
