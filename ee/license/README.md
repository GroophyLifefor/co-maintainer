# License key setup

The product trusts the public keys listed in `keys.ts`, and the list is empty until the license signing key's public half is added. The private key stays on the signing machine and is never read by the product.

1. On the machine with the private key: `node ee/license/public_key.ts /path/to/private-key.pem k-1` (the key id is optional). The key must be an unencrypted Ed25519 PEM (what `openssl genpkey -algorithm ed25519` writes, not an OpenSSH key file). It prints the public key and a ready line, and nothing from the private key.
2. Paste the printed line inside `LICENSE_KEYS` in `ee/license/keys.ts`. Keep a second, offline spare key in the same list.
3. Check it: sign a test license with that private key and run it through `verifyLicenseFile`.

## Signing a license

`node ee/license/sign.ts --key PRIVATE.pem --kid k-1 --kind enterprise --customer-id ID --customer-name "Name" --install-id INSTALL_ID --seats 40 --modules sso,rbac --not-before 2027-01-01T00:00:00Z --expires 2028-01-01T00:00:00Z --out customer.license --ledger ledger.jsonl`

It checks the file against the key's public half, writes the license file (it refuses to overwrite one) and adds one line to the ledger. Each ledger line holds the hash of the line before it and the hash of the license file, so an edited or removed line breaks the chain. The last line has no line after it, so the ledger alone cannot show an edit or removal at its end: the command prints the ledger head (the hash of the last line) after every run, and once the ledger holds licenses the next run refuses to append unless it gets that head back (`--head HASH`, or `--head-file FILE`, which the run also updates). Keep the head file somewhere other than the ledger. Runs are serialised by a `.lock` file next to the ledger, and if the ledger cannot be written the new license file is removed again. Neither the file nor the ledger holds a price or a payment plan. Keep the ledger on the signing machine, with the key.
