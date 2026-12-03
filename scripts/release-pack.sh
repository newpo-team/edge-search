#!/usr/bin/env bash
# Build every library package and write versioned tarballs to ./packs (gitignored).
#   pnpm release:pack
# `pnpm pack` swaps `workspace:^` for the exact release range and applies publishConfig.exports
# (dist/ entry points), so the tarballs behave like the published packages.
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(node -p "require('./packages/core/package.json').version")
for p in packages/*/package.json; do
  test "$(node -p "require('./$p').version")" = "$version" || { echo "$p is not $version (all packages share one version)" >&2; exit 1; }
done

rm -rf packs && mkdir packs
pnpm build
for d in core backend-memory backend-sqlite backend-sharded hybrid backend-segments; do
  (cd "packages/$d" && pnpm pack --pack-destination ../../packs >/dev/null)
done
(cd packs && sha256sum *.tgz > SHA256SUMS && ls -l)
echo "edge-search $version packed in $(pwd)/packs"
