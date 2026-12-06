/**
 * Subprocess hard-memory verifier for Cloudflare Workers 128 MB isolate compliance.
 *
 * Runs 200 diverse real visajobs queries against an already-built Format v2 segment store under
 * a strict V8 `--max-old-space-size` limit (e.g. 96 MB — leaving safety margin under 128 MB)
 * and reports peak V8 heapUsed, external, arrayBuffers, RSS, and SharedPageCacheV2 retainedBytes.
 *
 * Usage:
 *   node --max-old-space-size=96 --import tsx bench/visajobs/verify-memory.ts <storeDir> <queriesJsonFile>
 */
import { readFileSync } from 'node:fs';
import {
  EngineCacheV2,
  fsStoreV2,
  SegmentsV2Index,
  SharedPageCacheV2,
} from '../../packages/backend-segments/src/v2/index.js';
import type { SearchRequest } from '@edge-search/core';
import { JOBS_INDEX, JOBS_SCHEMA, type JobDoc } from './schema.js';

const [storeDir, queriesFile] = process.argv.slice(2);
if (!storeDir || !queriesFile) {
  throw new Error('Usage: verify-memory.ts <storeDir> <queriesJsonFile>');
}

const reqs = JSON.parse(readFileSync(queriesFile, 'utf8')) as SearchRequest[];
const store = fsStoreV2(storeDir);
const shared = new SharedPageCacheV2(32 << 20);
const engineCache = new EngineCacheV2();
const ix = new SegmentsV2Index<JobDoc>({
  store,
  name: JOBS_INDEX,
  schema: JOBS_SCHEMA,
  manifestTtlMs: 60_000,
  sharedCacheBytes: 32 << 20,
  engineCache,
  pages: { pageSize: 64 << 10, coalesceGap: 64 << 10, budget: 16 << 20, shared },
});

await ix.manifest();
let peakHeapUsedMb = 0;
let peakExternalMb = 0;
let peakArrayBuffersMb = 0;
let peakRssMb = 0;
let peakRetainedMb = 0;

for (let i = 0; i < reqs.length; i++) {
  await ix.search(reqs[i]!);
  if (i % 10 === 0 || i === reqs.length - 1) {
    const mu = process.memoryUsage();
    peakHeapUsedMb = Math.max(peakHeapUsedMb, mu.heapUsed / 1048576);
    peakExternalMb = Math.max(peakExternalMb, mu.external / 1048576);
    peakArrayBuffersMb = Math.max(peakArrayBuffersMb, mu.arrayBuffers / 1048576);
    peakRssMb = Math.max(peakRssMb, mu.rss / 1048576);
    peakRetainedMb = Math.max(peakRetainedMb, shared.retainedBytes / 1048576);
  }
}

console.log(
  JSON.stringify({
    queriesRun: reqs.length,
    peakHeapUsedMb: +peakHeapUsedMb.toFixed(2),
    peakExternalMb: +peakExternalMb.toFixed(2),
    peakArrayBuffersMb: +peakArrayBuffersMb.toFixed(2),
    peakRssMb: +peakRssMb.toFixed(2),
    peakSharedCacheMb: +peakRetainedMb.toFixed(2),
    fitsUnder128MbIsolate: peakHeapUsedMb + peakArrayBuffersMb < 128,
  }),
);
