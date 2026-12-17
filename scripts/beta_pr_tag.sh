#!/usr/bin/env bash
# Points the per-PR npm dist-tag at a published beta.
#
# `publish-beta.yml` publishes under `beta`, which always means "the latest
# beta" and so is overwritten by whichever PR published last. A beta version
# named <version>-beta.<pr>.<n> also gets `pr-<pr>`, so a tester can install
# `co-maintainer@pr-240` and get the newest beta of that PR.
#
#   VERSION  the prerelease version that was published (or already was)
#
# Any other prerelease shape is skipped without an error. `latest` is never
# touched. Set DRY_RUN=1 to print the command instead of running it.
set -euo pipefail

version="${VERSION:?VERSION is required}"
pattern='^[0-9]+\.[0-9]+\.[0-9]+-beta\.([0-9]+)\.[0-9]+$'

if [[ ! "$version" =~ $pattern ]]; then
  echo "::notice::$version is not <version>-beta.<pr>.<n>, no pr dist-tag to set"
  exit 0
fi

tag="pr-${BASH_REMATCH[1]}"
if [ "${DRY_RUN:-}" = "1" ]; then
  echo "dry-run: npm dist-tag add co-maintainer@$version $tag"
  exit 0
fi
npm dist-tag add "co-maintainer@$version" "$tag"
echo "::notice::npm tag $tag now points at co-maintainer@$version"
