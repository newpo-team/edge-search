/**
 * The per-query memory bound: queries read only byte ranges (no read exceeds one GET of `maxGet` bytes, no large
 * object is ever read whole), and the bytes a query holds — pages plus decoded postings — stay under a bound set by
 * the page budget, independent of how big the segments are.
 */
import { describe, expect, it } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import { suite } from '../../../bench/queries.js';
import { memoryStore, SegmentsIndex } from '../src/index.js';

const PAGE = 8 << 10;
const BUDGET = 256 << 10;

async function measure(count: number) {
  const store = memoryStore({ maxRead: 64 << 10 });
  const opts = { store, name: 'jobs', schema: jobSchema as never, maxWriteDocs: count };
  const writer = new SegmentsIndex<Job>({ ...opts, pages: { pageSize: PAGE, budget: 32 << 20, maxGet: 64 << 10 } });
  await writer.upsert([...jobs({ seed: 3, count })]);
  let bytes = 0;
  for (const [k, v] of store.objects) if (k.includes('/seg/')) bytes += v.bytes.length;
  const ix = new SegmentsIndex<Job>({ ...opts, pages: { pageSize: PAGE, budget: BUDGET, maxGet: 64 << 10 } });
  let peakPages = 0;
  let peakDecoded = 0;
  for (const q of suite) {
    await ix.search({ ...q.req, highlight: true });
    peakPages = Math.max(peakPages, ix.lastStats!.peakHeld);
    peakDecoded = Math.max(peakDecoded, ix.lastStats!.peakDecoded);
  }
  return { bytes, peakPages, peakDecoded };
}

describe('per-query memory bound', () => {
  it('holds ≤ 2 × the page budget + 1 MiB of decoded postings, whatever the segment size', async () => {
    const small = await measure(6_000);
    const big = await measure(24_000);
    // The index is many times larger than the budget…
    expect(big.bytes).toBeGreaterThan(20 * BUDGET);
    // …yet a query holds at most the budget plus the pages of the reads in flight.
    for (const r of [small, big]) {
      expect(r.peakPages).toBeLessThanOrEqual(2 * BUDGET);
      expect(r.peakDecoded).toBeLessThanOrEqual(1 << 20);
    }
    // and the bound does not grow with the corpus
    expect(big.peakPages).toBeLessThanOrEqual(2 * BUDGET);
    console.log({ small, big });
  }, 120_000);
});
