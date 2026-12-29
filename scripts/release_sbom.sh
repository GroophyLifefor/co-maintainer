#!/usr/bin/env bash
# Attaches a CycloneDX SBOM of the npm package to the GitHub Release of the
# version in package.json. `publish.yml` runs it after the release is created.
#
# Only a release whose tag is at this commit gets one: a later push to main with
# the same version leaves a release that is already out alone. A re-run after a
# failed upload adds the missing file. A beta has no release.
#
# Needs GH_TOKEN and GITHUB_SHA.
set -euo pipefail

version="$(node -p "require('./package.json').version")"
if [[ "$version" == *-* ]]; then
  echo "v$version: a beta gets no release, so no SBOM"
  exit 0
fi

tagged="$(git ls-remote origin "refs/tags/v$version" | cut -f1)"
if [[ "$tagged" != "$GITHUB_SHA" ]]; then
  echo "v$version: the release is not of this commit, left alone"
  exit 0
fi

file="co-maintainer-$version.cdx.json"
assets="$(gh release view "v$version" --json assets --jq '.assets[].name')"
if grep -qxF "$file" <<<"$assets"; then
  echo "v$version: $file is already attached"
  exit 0
fi

# What `npm i co-maintainer` brings in: no development dependencies.
npm sbom --sbom-format=cyclonedx --sbom-type=application --omit=dev --package-lock-only >"$file"
gh release upload "v$version" "$file"
echo "v$version: attached $file"
