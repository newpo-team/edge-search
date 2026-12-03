// Rows read and latency of disjunctive facets on local D1 (Miniflare), N synthetic job postings.
//   tsx bench/local/disjunctive-cost.ts [N]
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import type { SearchRequest } from '@edge-search/core';
import { jobs, jobSchema } from '../generator/jobs.ts';
import { localD1 } from './d1-proxy.ts';

const N = Number(process.argv[2] ?? 50_000);
const { db, dispose } = await localD1();
try {
  const ix = new SqliteIndex({ driver: d1Driver(db), name: 'j', schema: jobSchema });
  for (let i = 0; i < N; i += 5000) await ix.upsert([...jobs({ count: Math.min(5000, N - i), start: i })]);
  await ix.refreshStats();
  const cases: Array<[string, SearchRequest]> = [
    ['browse: state filter, facets state+category', { filters: { state: 'CA' }, facets: ['state', 'category'] }],
    ['narrow: nurse + state', { q: 'nurse', filters: { state: 'TX' }, facets: ['state', 'employment_type'] }],
    [
      'broad: engineer + state any + seniority',
      {
        q: 'engineer',
        filters: { state: { any: ['CA', 'NY'] }, seniority: 'Senior' },
        facets: ['state', 'seniority', 'category'],
      },
    ],
  ];
  const reps = 7;
  console.log(
    `| query (${N} docs) | disjunctive | rows read | statements | p50 ms | total | facetsExact |\n|---|---|---|---|---|---|---|`,
  );
  for (const [name, req] of cases)
    for (const d of [false, true]) {
      const r: SearchRequest = { ...req, ...(d ? { disjunctiveFacets: true } : {}), prefix: false };
      await ix.search(r); // warm
      const times: number[] = [];
      let last;
      for (let i = 0; i < reps; i++) {
        const t = performance.now();
        last = await ix.search(r);
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      console.log(
        `| ${name} | ${d ? 'yes' : 'no'} | ${last!.meta?.rowsRead} | ${last!.meta?.statements} | ${times[reps >> 1]!.toFixed(1)} | ${last!.total} | ${last!.facetsExact} |`,
      );
    }
} finally {
  await dispose();
}
