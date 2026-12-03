// Rows read and latency of collapsed searches (one hit per company) on local D1 (Miniflare), N synthetic postings.
//   tsx bench/local/collapse-cost.ts [N]
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import type { SearchRequest } from '@edge-search/core';
import { jobs, jobSchema } from '../generator/jobs.ts';
import { localD1 } from './d1-proxy.ts';

const N = Number(process.argv[2] ?? 50_000);
const { db, dispose } = await localD1();
try {
  const ix = new SqliteIndex({ driver: d1Driver(db), name: 'j', schema: jobSchema });
  for (let i = 0; i < N; i += 5000) await ix.upsert([...jobs({ count: Math.min(5000, N - i), start: i })]);
  const cases: Array<[string, SearchRequest]> = [
    ['nurse (narrow)', { q: 'nurse' }],
    ['engineer (broad)', { q: 'engineer' }],
    ['engineer, page 3', { q: 'engineer', page: 3 }],
    ['engineer sorted by salary', { q: 'engineer', sort: [{ field: 'salary_max', dir: 'desc' }] }],
    ['browse, state filter', { filters: { state: 'CA' } }],
  ];
  console.log(
    `| query (${N} docs, limit 20) | collapse company | rows read | round trips | p50 ms | hits | collapseExact |\n|---|---|---|---|---|---|---|`,
  );
  for (const [name, req] of cases)
    for (const c of [false, true]) {
      const r: SearchRequest = { ...req, prefix: false, ...(c ? { collapse: { field: 'company' } } : {}) };
      await ix.search(r);
      const times: number[] = [];
      let last;
      for (let i = 0; i < 7; i++) {
        const t = performance.now();
        last = await ix.search(r);
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      console.log(
        `| ${name} | ${c ? 'yes' : 'no'} | ${last!.meta?.rowsRead} | ${last!.meta?.roundTrips} | ${times[3]!.toFixed(1)} | ${last!.hits.length} | ${last!.collapseExact ?? '—'} |`,
      );
    }
} finally {
  await dispose();
}
