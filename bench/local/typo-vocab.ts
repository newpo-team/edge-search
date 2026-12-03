// Typo corrections on a large vocabulary, local D1 (Miniflare): refreshTerms() cost, then rows read, round trips,
// latency and accuracy of corrections for random typos (any position, 30% at the first letter).
//   tsx bench/local/typo-vocab.ts [terms=100000] [queries=200]
// Synthetic words (syllables, no trailing "s" so the plural stemmer leaves them alone), each in two documents.
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import { localD1 } from './d1-proxy.ts';

const TERMS = Number(process.argv[2] ?? 100_000);
const QUERIES = Number(process.argv[3] ?? 200);

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r = rng(1);
const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
const ONSETS = [
  'b',
  'c',
  'd',
  'f',
  'g',
  'h',
  'k',
  'l',
  'm',
  'n',
  'p',
  'r',
  't',
  'v',
  'w',
  'z',
  'br',
  'cr',
  'st',
  'tr',
  'ch',
  'sh',
  'pl',
  'gr',
];
const VOWELS = ['a', 'e', 'i', 'o', 'u', 'ai', 'ea', 'ou', 'io'];
const CODAS = ['', '', 'n', 'r', 'l', 't', 'm', 'nd', 'ck', 'ng'];
const word = () => {
  let w = '';
  const syl = 2 + Math.floor(r() * 3);
  for (let i = 0; i < syl; i++) w += pick(ONSETS) + pick(VOWELS) + (i === syl - 1 ? pick(CODAS) : '');
  return w;
};
const vocab = new Set<string>();
while (vocab.size < TERMS) {
  const w = word();
  if (w.length >= 5 && !w.endsWith('s')) vocab.add(w);
}
const words = [...vocab];

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
function typo(w: string, first: boolean): string {
  const op = Math.floor(r() * 4);
  const p = first ? 0 : Math.floor(r() * w.length);
  const c = pick([...LETTERS]);
  if (op === 0) return w.slice(0, p) + (c === w[p] ? 'q' : c) + w.slice(p + 1);
  if (op === 1) return w.slice(0, p) + w.slice(p + 1);
  if (op === 2) return w.slice(0, p) + c + w.slice(p);
  return p + 1 < w.length ? w.slice(0, p) + w[p + 1] + w[p] + w.slice(p + 2) : w + c;
}

const schema = { id: 'id', fields: { body: { weight: 1 } } } as const;
const { db, dispose } = await localD1();
try {
  const ix = new SqliteIndex({ driver: d1Driver(db), name: 'v', schema });
  // 50 words per document; every word in two documents (df 2, kept by refreshTerms).
  const docs: Array<{ id: string; body: string }> = [];
  for (let copy = 0; copy < 2; copy++)
    for (let i = 0; i < words.length; i += 50)
      docs.push({ id: `${copy}-${i}`, body: words.slice(i, i + 50).join(' ') });
  for (let i = 0; i < docs.length; i += 2000) await ix.upsert(docs.slice(i, i + 2000));
  let t = performance.now();
  const r1 = await ix.refreshTerms();
  const refreshMs = performance.now() - t;
  t = performance.now();
  const r2 = await ix.refreshTerms();
  const refresh2Ms = performance.now() - t;
  console.log(`vocabulary ${TERMS} terms, ${docs.length} documents`);
  console.log(
    `refreshTerms, first:  ${r1.terms} terms, read ${r1.rowsRead}, wrote ${r1.rowsWritten} rows, ${refreshMs.toFixed(0)} ms`,
  );
  console.log(`refreshTerms, again:  read ${r2.rowsRead}, wrote ${r2.rowsWritten} rows, ${refresh2Ms.toFixed(0)} ms`);

  const stats = { n: 0, rows: 0, trips: 0, ms: [] as number[], ok: 0, okFirst: 0, nFirst: 0, maxRows: 0 };
  const base = await ix.search({ q: 'zzzzzz', prefix: false }); // the per-query cost without a correction
  while (stats.n < QUERIES) {
    const want = pick(words);
    const first = r() < 0.3;
    const q = typo(want, first);
    if (vocab.has(q) || q.length < 5) continue;
    t = performance.now();
    const res = await ix.search({ q, prefix: false, limit: 5 });
    stats.ms.push(performance.now() - t);
    stats.n++;
    stats.rows += Number(res.meta!.rowsRead);
    stats.maxRows = Math.max(stats.maxRows, Number(res.meta!.rowsRead));
    stats.trips += Number(res.meta!.roundTrips);
    if (res.suggestion === want) stats.ok++;
    if (first) {
      stats.nFirst++;
      if (res.suggestion === want) stats.okFirst++;
    }
  }
  stats.ms.sort((a, b) => a - b);
  console.log(
    `| terms | typo queries | rows read, avg (max) | uncorrected query rows | round trips | p50 ms | p95 ms | correct | correct, first letter |\n|---|---|---|---|---|---|---|---|---|`,
  );
  console.log(
    `| ${TERMS} | ${stats.n} | ${(stats.rows / stats.n).toFixed(0)} (${stats.maxRows}) | ${base.meta!.rowsRead} | ${(stats.trips / stats.n).toFixed(2)} | ` +
      `${stats.ms[Math.floor(stats.n / 2)]!.toFixed(1)} | ${stats.ms[Math.floor(stats.n * 0.95)]!.toFixed(1)} | ` +
      `${((stats.ok / stats.n) * 100).toFixed(1)}% | ${((stats.okFirst / stats.nFirst) * 100).toFixed(1)}% |`,
  );
} finally {
  await dispose();
}
