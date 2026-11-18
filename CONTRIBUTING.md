# Contributing

Thanks for helping! Bug reports with a minimal schema + documents + request are the most useful issues.

## Setup

```sh
pnpm install
pnpm check          # typecheck, lint, format check, unit tests
pnpm test:workers   # integration tests in Miniflare (D1, Durable Objects, R2, service bindings)
pnpm relevance      # relevance metrics on the judged set
pnpm build          # compile every package to dist/
```

Requirements: Node ≥ 22.5 (tests use `node:sqlite`), pnpm 10.

## Layout

- `packages/core` — API types, analyzer, query parser, filters, highlighting, cursors, merging; `testing/contract.ts` is
  the behaviour every backend must have.
- `packages/backend-*` — memory, sqlite (FTS5 on D1 / Durable Objects / node:sqlite), sharded.
- `packages/worker` — the deployable Worker.
- `bench/` — synthetic corpus generator, benchmark worker and runner, relevance set.
- `docs/` — user documentation.

## Rules of thumb

- **Behaviour changes go into the contract suite** so every backend keeps agreeing. Backend-specific behaviour gets its
  own tests next to the backend.
- **Rows read and written are a product feature**: when you change SQL, run the local benchmark for the affected query
  class (`bench/local/pipeline.sh`, see docs/benchmarks.md) and mention the effect in the PR.
- Keep packages dependency-free at runtime (only `@edge-search/*` and platform APIs).
- Public API changes need TSDoc and an entry in `docs/api.md`.
- Add a line to `CHANGELOG.md` under "Unreleased".

## Releases

Semantic versioning; all packages share one version. Bump versions, move "Unreleased" in the changelog under the new
version, tag `vX.Y.Z`, push — the release workflow publishes to npm with provenance.
