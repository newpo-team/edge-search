# Relevance

`bench/relevance/` holds a small hand-judged test set: 60 job postings and 24 queries with graded judgments
(3 = exactly what the searcher wants, 2 = clearly relevant, 1 = marginal, unlisted = not relevant). The queries were
written to exercise what usually goes wrong:

- field weighting (a word in the title vs. the same word in passing in a description or a company name),
- multi-word intent (`senior software engineer backend`, `icu nurse`), plurals (`nurses`),
- near-miss distractors (`Mechanic` for "mechanical engineer", `Project Manager` for "product manager",
  `Pharmacy Technician` for "pharmacist"),
- typos (`sofware enginer`, `registred nurse`, `kubernets`), prefixes (`pharm`, `physical ther`),
- phrases (`"machine learning engineer"`), company names (`northwind`, `helix cloud devops`),
- exclusion (`engineer -software`) and partial-match fallback (`python quantitative trading`).

Run it with `pnpm relevance` (prints the table and the weakest queries, writes `bench/results/relevance.json`); a
regression test (`bench/test/relevance.test.ts`) fails CI if NDCG@10 drops below the recorded baseline.

## Results (v0.1.0)

| Backend             | NDCG@10 | P@5   | MRR   |
| ------------------- | ------- | ----- | ----- |
| memory              | 0.918   | 0.929 | 0.895 |
| sqlite (FTS5)       | 0.931   | 0.946 | 0.868 |
| sharded, 4 × sqlite | 0.933   | 0.929 | 0.944 |

NDCG@10 uses gains 2^grade − 1; P@5 counts grade ≥ 2 as relevant (denominator min(5, #relevant)); MRR is the
reciprocal rank of the first grade-3 result.

Notes:

- The sqlite backend's ranking is FTS5's BM25 with query-time column weights. It completes the last word as
  `("word" OR "word"*)`, so exact matches outrank completions (+0.015 NDCG@10 over a plain prefix query).
- The memory backend adds a head-field bonus (whole query equals / starts the title) and weights typo and prefix
  matches below exact ones; its weakest query is `engineer -software`, where short titles with "engineer" in a passing
  role compete.
- Sharding does not hurt relevance here (per-shard statistics, see [sharding.md](sharding.md)); the small differences
  come from ties being broken by shard.
- A 60-document set is a regression guard and a sanity check, not a substitute for judging your own queries on your
  own data: log real queries, label the top 10 of a sample, and extend `corpus.ts` / `judgments`.

## Typos in the first letter

`firstLetterJudgments` (corpus.ts) holds six queries with a first-letter typo — substituted (`xubernetes`), dropped
(`harmacist`, `mechanical ngineer`), inserted (`eregistered nurse`), swapped (`osftware engineer`, `gneomics`) — judged
like their correct forms. `pnpm relevance` reports them separately (sqlite vocabularies refreshed with
`refreshTerms()`, as the maintenance cron does), and CI requires NDCG@10 ≥ 0.85.

| Backend             | NDCG@10 before → after | P@5 before → after | MRR before → after |
| ------------------- | ---------------------- | ------------------ | ------------------ |
| memory              | 0.474 → 0.890          | 0.444 → 0.900      | 0.413 → 0.792      |
| sqlite (FTS5)       | 0.457 → 0.949          | 0.444 → 0.967      | 0.389 → 0.833      |
| sharded, 4 × sqlite | 0.428 → 0.949          | 0.444 → 0.933      | 0.417 → 0.889      |

The main judged set is unchanged by first-letter corrections (they only run when nothing with the right first letter
fits). The memory backend's weakest is `osftware engineer`: it expands every vocabulary term within reach and weights
typo matches down, so short postings mentioning "engineer" compete.

## Boosts and geo

`bench/relevance/boosts.ts` adds three checks (run by `pnpm relevance` and guarded in CI):

| Backend             | Main set NDCG@10, plain → mild boosts¹ | Intent set NDCG@10, plain → boosts² | Geo precision / recall³ |
| ------------------- | -------------------------------------- | ----------------------------------- | ----------------------- |
| memory              | 0.918 → 0.924                          | 0.927 → 1.000                       | 1 / 1                   |
| sqlite              | 0.931 → 0.917                          | 0.927 → 0.965                       | 1 / 1                   |
| sharded, 3 × sqlite | 0.935 → 0.907                          | 0.797 → 0.828                       | 1 / 1                   |

¹ The 60-posting judged set, whose judges ignored dates; postings get deterministic dates and sponsor scores and the
boosts are recency (`weight` 0.3, `scale` 14 days) + sponsor score (`factor` 0.15, `max` 0.45). The guard allows at
most −0.05. ² 24 near-identical postings where the searcher wants fresh postings from sponsoring employers (grade 3 =
both, 2 = one, 1 = neither) — plain BM25 cannot separate them. ³ "nurse" within 60 km of Houston vs the true in-radius
set.

On the 3-shard configuration the intent set has ~9 documents per shard, so per-shard BM25 statistics differ more than
the mild boosts; at real shard sizes statistics converge (see sharding.md).
