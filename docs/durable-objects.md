# FTS5 in Durable Object SQLite — verified

**Verdict: SQLite-backed Durable Objects support everything the sqlite backend uses.** Checked on 2026-11-18 by
deploying a probe Durable Object (`bench/remote/do-probe/`) on Cloudflare (compatibility date 2026-11-01) and running
each feature; the raw result is in `bench/results/do-fts5-probe-2026-11-18.json`. The same features are exercised by
the integration tests (`packages/worker/test`, Miniflare) on every CI run.

| Feature                                                                                                                          | Result | Billing observed                   |
| -------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------- |
| `CREATE VIRTUAL TABLE … USING fts5(…, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0', prefix='2 3')` | ✅     | —                                  |
| `fts5vocab` (`row`, `col`)                                                                                                       | ✅     | 1 row read per looked-up term      |
| `tokenize='trigram'`                                                                                                             | ✅     |                                    |
| `INSERT OR REPLACE` into FTS from `json_each(?)` (2,000 rows)                                                                    | ✅     | 2,000 rows written (1 per FTS row) |
| `MATCH` with column filters, `AND`/`OR`/`NOT`, prefix `"3"*`                                                                     | ✅     |                                    |
| `rank MATCH 'bm25(5.0, 0)' ORDER BY rank LIMIT 5`                                                                                | ✅     | 4 rows read (≈ rows returned)      |
| `count(*)` over a MATCH (2,000 matches)                                                                                          | ✅     | 2,000 rows read (1 per match)      |
| `DELETE` from a contentless_delete table                                                                                         | ✅     | 1 row written                      |
| JSON operators `->`, `->>`; `WITH … AS MATERIALIZED`                                                                             | ✅     |                                    |

Rows read / written follow the same rules as D1 (rows each cursor yields; one written row per FTS row), so the cost
model in [costs.md](costs.md) applies to both. Durable Object SQLite has its own included allowance on Workers Paid
(25 billion rows read, 50 million rows written, 5 GB-month per month) and bills storage at $0.20/GB-month (D1:
$0.75/GB-month), plus requests ($0.15/M) and duration ($12.50/M GB-s) for the object itself.

## D1 or Durable Objects for shards?

|                        | D1                                                | Durable Object (`SearchShard`)                             |
| ---------------------- | ------------------------------------------------- | ---------------------------------------------------------- |
| Round trips per search | 1–3 Worker → D1                                   | 1 Worker → DO (the search runs inside the object)          |
| Read scaling           | read replicas (`readReplicas: true`, D1 sessions) | one object per shard (≈ 1,000 req/s soft limit per object) |
| Storage price          | $0.75 / GB-month                                  | $0.20 / GB-month                                           |
| Per-query extras       | none                                              | DO request + duration                                      |
| Operations             | `wrangler d1` tooling, Time Travel, REST export   | export via the worker (`/export`)                          |
| Size limit             | 10 GB per database                                | 10 GB per object                                           |

D1 is the simpler default; Durable Objects are cheaper to store, avoid repeated round trips for typo/sorted queries
and suit many small per-tenant indexes.
