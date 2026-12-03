#!/usr/bin/env bash
# Pin a consumer project to one edge-search release. Copy this file into the consumer (scripts/) and run it from there.
#
#   scripts/update-edge-search.sh 0.2.0              # downloads the release assets (needs `gh auth login`)
#   scripts/update-edge-search.sh ~/dev/edge-search/packs   # a directory with the tarballs (pnpm release:pack)
#   scripts/update-edge-search.sh 0.2.0 --add memory # also start using @edge-search/memory
#   scripts/update-edge-search.sh 0.2.0 --no-install # edit files only
#
# What it does, in the consumer's root (the directory with package.json):
#   - replaces vendor/edge-search/*.tgz with the 4 tarballs of that version (committed to git, so every fresh
#     clone, worktree and CI/deploy build installs the same code with no registry or token)
#   - points every @edge-search/* dependency already in package.json (plus --add ones) at
#     file:vendor/edge-search/edge-search-<pkg>-<version>.tgz
#   - adds overrides (npm `overrides`, pnpm `pnpm.overrides`) so the packages' own dependency on
#     @edge-search/core resolves to the vendored tarball instead of the registry
#   - runs npm install (or pnpm install if there is a pnpm-lock.yaml)
# Import specifiers stay `@edge-search/core`, `@edge-search/sqlite`, ...
set -euo pipefail

src=${1:?usage: update-edge-search.sh <version|dir-with-tarballs> [--add memory,sqlite,sharded,hybrid] [--no-install]}
shift
add=""; install=1
while [ $# -gt 0 ]; do
  case $1 in
    --add) add=${2:?}; shift 2 ;;
    --no-install) install=0; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

root=$(pwd)
test -f package.json || { echo "run from the project root (no package.json here)" >&2; exit 1; }

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
if [ -d "$src" ]; then
  cp "$src"/edge-search-*.tgz "$stage"/
  [ -f "$src/SHA256SUMS" ] && cp "$src/SHA256SUMS" "$stage"/
else
  version=${src#v}
  gh release download "v$version" -R "${EDGE_SEARCH_REPO:?set EDGE_SEARCH_REPO=owner/repo to download a release}" -p 'edge-search-*.tgz' -p SHA256SUMS -D "$stage"
fi
(cd "$stage" && { [ -f SHA256SUMS ] && sha256sum -c --quiet SHA256SUMS; true; })
ls "$stage"/edge-search-core-*.tgz >/dev/null

mkdir -p vendor/edge-search
rm -f vendor/edge-search/edge-search-*.tgz
cp "$stage"/edge-search-*.tgz vendor/edge-search/

ADD="$add" node --input-type=module -e '
import fs from "node:fs";
const pj = JSON.parse(fs.readFileSync("package.json", "utf8"));
const tgz = Object.fromEntries(
  fs.readdirSync("vendor/edge-search").map((f) => [f.match(/^edge-search-(\w+)-\d/)?.[1], f]).filter(([k]) => k));
const pnpm = fs.existsSync("pnpm-lock.yaml");
const want = new Set(["core"]);
for (const sect of ["dependencies", "devDependencies"])
  for (const k of Object.keys(pj[sect] ?? {})) if (k.startsWith("@edge-search/")) want.add(k.slice(13));
for (const a of (process.env.ADD || "").split(",").filter(Boolean)) want.add(a);
const spec = (n) => `file:vendor/edge-search/${tgz[n]}`;
const sect = pj.dependencies ?? (pj.dependencies = {});
for (const n of want) {
  if (!tgz[n]) throw new Error(`no tarball for @edge-search/${n}`);
  for (const s of ["dependencies", "devDependencies"]) if (pj[s]?.[`@edge-search/${n}`]) pj[s][`@edge-search/${n}`] = spec(n);
  if (!pj.dependencies[`@edge-search/${n}`] && !pj.devDependencies?.[`@edge-search/${n}`]) sect[`@edge-search/${n}`] = spec(n);
}
const ov = pnpm ? (pj.pnpm ??= {}).overrides ??= {} : (pj.overrides ??= {});
for (const n of Object.keys(tgz)) if (n !== "worker") ov[`@edge-search/${n}`] = spec(n);
pj.dependencies = Object.fromEntries(Object.entries(pj.dependencies).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync("package.json", JSON.stringify(pj, null, 2) + "\n");
'

if [ "$install" = 1 ]; then
  if [ -f pnpm-lock.yaml ]; then pnpm install; else npm install --no-audit --no-fund; fi
fi
echo "pinned: $(ls vendor/edge-search | grep -v SHA | tr '\n' ' ')"
