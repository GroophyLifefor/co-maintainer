/** The public keys this build trusts for licenses.
 *
 * Empty until the real public keys are added: the private key is held by one
 * person, offline, and a key is never made up here. With no key, every
 * license file is refused as an unknown key and the product runs as free.
 * Tests use their own keys and never put one in this list. */
import type { PublicKeys } from "./format.ts";

export const LICENSE_KEYS: PublicKeys = {};

/** The public key that signs the `ee/` manifest of a release. A separate key
 * from the license keys. The private half is the `CM_MANIFEST_KEY` secret of
 * the release workflows and is never in the repo. Tests that sign their own
 * manifests pass their own keys. */
export const MANIFEST_KEYS: Readonly<Record<string, string>> = {
  "ee-1": `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAnRzQuvMh4FaqPSAwUTF/nwwbNT9EO2FIYnZSkB1W/5c=
-----END PUBLIC KEY-----
`,
};
