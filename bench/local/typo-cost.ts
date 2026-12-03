// Rows read and latency of typo corrections (same first letter vs first-letter typos) on local D1 (Miniflare).
//   tsx bench/local/typo-cost.ts [N]
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import { jobs, jobSchema } from '../generator/jobs.ts';
import { localD1 } from './d1-proxy.ts';

const N = Number(process.argv[2] ?? 50_000);
const { db, dispose } = await localD1();
try {
  const ix = new SqliteIndex({ driver: d1Driver(db), name: 'j', schema: jobSchema });
  for (let i = 0; i < N; i += 5000) await ix.upsert([...jobs({ count: Math.min(5000, N - i), start: i })]);
  const refresh = await ix.refreshTerms();
  console.log(
    `vocabulary: ${refresh.terms} terms (refreshTerms read ${refresh.rowsRead} rows, wrote ${refresh.rowsWritten})`,
  );
  const queries = [
    ['correct', 'software'],
    ['typo inside the word', 'sofware'],
    ['typo inside the word', 'registred nurse'],
    ['first letter substituted', 'xoftware'],
    ['first letter dropped', 'oftware'],
    ['first two letters swapped', 'osftware'],
    ['first letter substituted', 'kurse'],
    ['first letter dropped', 'harmacist'],
    ['no correction exists', 'zqxwvut'],
  ];
  console.log(
    `| query (${N} docs) | kind | suggestion | rows read | round trips | p50 ms |\n|---|---|---|---|---|---|`,
  );
  for (const [kind, q] of queries) {
    await ix.search({ q, prefix: false });
    const times: number[] = [];
    let last;
    for (let i = 0; i < 7; i++) {
      const t = performance.now();
      last = await ix.search({ q, prefix: false });
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    console.log(
      `| \`${q}\` | ${kind} | ${last!.suggestion ?? '—'} | ${last!.meta?.rowsRead} | ${last!.meta?.roundTrips} | ${times[3]!.toFixed(1)} |`,
    );
  }
} finally {
  await dispose();
}
