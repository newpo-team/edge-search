# Releasing and consuming edge-search

Applications that use edge-search before it is on a registry do not link to a checkout of this repository. Each one
installs **pinned tarballs** committed in its own `vendor/edge-search/`, so a fresh clone, a worktree or a deploy build
gets exactly one known version: no registry, no token, and a change on `master` here never reaches a consumer until
someone re-pins it. Imports stay `@edge-search/core`, `@edge-search/sqlite`, `@edge-search/memory`, `@edge-search/sharded`, `@edge-search/hybrid`.

## Cut a release

1. Move `CHANGELOG.md` "Unreleased" under the new version and bump `version` in every `packages/*/package.json`
   (all packages share one version).
2. `pnpm check`, then `pnpm release:pack` (builds, then `pnpm pack` per library into `packs/`). `pnpm pack` replaces
   `workspace:^` with `^<version>` and applies `publishConfig.exports` (the `dist/` entry points), so the tarballs
   behave like published packages. `packs/SHA256SUMS` is written next to them.
3. Merge to `master`, tag `vX.Y.Z`, push the tag. The Release workflow publishes to npm when an `NPM_TOKEN` exists
   and attaches `packs/*.tgz` + `SHA256SUMS` to the GitHub release (used by step "Update a consumer" with a version).

## Update a consumer

Copy `scripts/update-edge-search.sh` into the consumer's `scripts/` (re-copy it when it changes here), then from the
consumer's root:

```sh
scripts/update-edge-search.sh 0.2.0                      # downloads the release assets with gh (private repo: gh auth login)
scripts/update-edge-search.sh ~/dev/edge-search/packs    # or tarballs from a local `pnpm release:pack`
scripts/update-edge-search.sh 0.2.0 --add memory         # start using another package
```

It replaces `vendor/edge-search/*.tgz`, points each `@edge-search/*` dependency at
`file:vendor/edge-search/edge-search-<pkg>-<version>.tgz`, adds `overrides` (`pnpm.overrides` with pnpm) so the packages'
dependency on `@edge-search/core` resolves to the vendored tarball, and runs `npm install` (or `pnpm install`).
Commit `package.json`, the lockfile and `vendor/edge-search/` together.

## Notes

- Tarballs are ~165 kB together; the git history of a consumer grows by that per re-pin.
- Do not use `file:../edge-search/...` links: they follow whatever is checked out in the other repository.
- Cloudflare Workers consumers: the packages stream where they touch R2 and fetch; keep it that way in consumer code
  (no `.text()` / `.json()` / `.arrayBuffer()` on large bodies).
