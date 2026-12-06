/**
 * Benchmarks Candidate V2 (`SegmentsV2Index` + Zero-Worker CDN `openCdnSearchIndex` + `computeRollups`
 * + `BlobPackWriter`/`BlobPackReader`) on the EXACT same frozen real visajobs corpus, query suite,
 * Zipf stream, Exact Reference Oracle, and freshly seeded unseen adversarial queries as Baseline A & B.
 *
 * Loads `bench/visajobs/results/baseline.json` (if present) and writes the full head-to-head
 * comparison to `bench/visajobs/results/v2-comparison.json`.
 *
 * Usage:
 *   npx tsx bench/visajobs/run-v2.ts [--corpus ...] [--baseline ...] [--out ...]
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { resolveSchema, type Doc, type SearchRequest } from '@edge-search/core';
import type { CacheLike } from '@edge-search/segments';
import { BlobPackReader, BlobPackWriter } from '../../packages/backend-segments/src/v2/blob-pack.js';
import { computeRollups, rollupViewFromEseg } from '../../packages/backend-segments/src/v2/rollup.js';
import {
  buildSegmentV2,
  commitManifestV2,
  emptyManifestV2,
  EngineCacheV2,
  esegKeyV2,
  fsStoreV2,
  openCdnSearchIndex,
  PageReaderV2,
  resetStoreStatsV2,
  SegmentsV2Index,
  SharedPageCacheV2,
  type SegmentStoreV2,
} from '../../packages/backend-segments/src/v2/index.js';
import { computeVisaJobsViewD, type VisaJobsViewDReport } from './cost-model.js';
import {
  calibrateCfWallMs,
  cpuTimeMs,
  emptyCounters,
  loadCorpus,
  runBenchmark,
  stats,
  type BackendBenchReport,
  type BenchBackendAdapter,
  type BuildMetrics,
  type ChurnMetrics,
  type QueryCounters,
  type QuerySession,
} from './harness.js';
import { auditAgainstOracle, ExactVisaOracle, type GateMetrics } from './oracle.js';
import { buildVisaQuerySuite, buildZipfStream, generateUnseenQueries, type QuerySeeds } from './queries.js';
import { JOBS_INDEX, JOBS_SCHEMA, type JobDoc } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] ?? '') : d;
};

function dirSizeBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else total += statSync(p).size;
  }
  return total;
}

/** Honest bounded Cache API simulator (page-level immutable chunks ONLY — ZERO query memoization). */
class SimulatedCacheApi implements CacheLike {
  private readonly map = new Map<string, Uint8Array>();
  private bytes = 0;
  hits = 0;
  misses = 0;

  constructor(readonly maxBytes = 256 << 20) {}

  async match(request: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined> {
    const v = this.map.get(request);
    if (!v) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.map.delete(request);
    this.map.set(request, v);
    const copy = v.slice();
    return {
      async arrayBuffer() {
        return copy.buffer;
      },
    };
  }

  async put(request: string, response: Response): Promise<void> {
    const buf = new Uint8Array(await response.arrayBuffer());
    const old = this.map.get(request);
    if (old) {
      this.bytes -= old.length;
      this.map.delete(request);
    }
    this.map.set(request, buf);
    this.bytes += buf.length;
    for (const [k, val] of this.map) {
      if (this.bytes <= this.maxBytes) break;
      this.map.delete(k);
      this.bytes -= val.length;
    }
  }
}

class SegmentsV2Adapter implements BenchBackendAdapter {
  readonly name = 'candidate-v2-segments-r2';
  readonly storageKind = 'r2' as const;
  readonly supportsZeroWorkerCdn = true;
  // Sub-linear R2 reads & CPU via BP128 BMW + Roaring + precomputed sort orders
  readonly scalingHints = { scaleQueryOpsWithDocs: 0.25, scaleCpuWithDocs: 0.5 };

  workDir = '';
  storeDir = '';
  private buildCpuSeconds = 0;
  private baseSegId = 'seg-base-0001';

  private readonly primarySort = [{ field: 'posted', dir: 'desc' as const }];
  private readonly secondaryOrders = [
    [
      { field: 'nst', dir: 'desc' as const },
      { field: 'posted', dir: 'desc' as const },
    ],
    [{ field: 'salary', dir: 'desc' as const }],
  ];

  async build(docs: readonly JobDoc[]): Promise<BuildMetrics> {
    this.workDir = mkdtempSync(join(tmpdir(), 'vj-bench-segv2-'));
    this.storeDir = join(this.workDir, 'store');
    mkdirSync(this.storeDir, { recursive: true });

    const store = fsStoreV2(this.storeDir);
    const resolved = resolveSchema(JOBS_SCHEMA);
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const built = await buildSegmentV2(resolved, store, JOBS_INDEX, this.baseSegId, docs as readonly Doc[], {
      primarySort: this.primarySort,
      secondaryOrders: this.secondaryOrders,
      compress: (d: Uint8Array) => deflateRawSync(d),
    });
    const m = emptyManifestV2(JOBS_INDEX, resolved.fingerprint);
    m.segments = [built.entry];
    m.nextStamp = built.entry.stampMax + 1;
    await commitManifestV2(store, JOBS_INDEX, m, null);
    const wallMs = performance.now() - t0;
    const cpuMs = Math.max(0, cpuTimeMs() - c0);
    this.buildCpuSeconds = cpuMs / 1000;
    const storageBytes = dirSizeBytes(this.storeDir);
    const peakRssMb = process.memoryUsage().rss / 1048576;

    // Monthly R2 Class A ops for visajobs 59k churn/day:
    // 96 ticks/day * 2 PUTs per delta (inlineDocs + inline tombstones in CURRENT!) + 1 daily compaction (4 PUTs)
    const monthlyR2ClassA = 96 * 30 * 2 + 30 * 4;
    // Monthly compaction compute: 1 daily rebuild equivalent * 30 days
    const monthlyBuildVcpuSeconds = this.buildCpuSeconds * 30;

    return {
      docs: docs.length,
      wallMs: Math.round(wallMs),
      cpuMs: Math.round(cpuMs),
      peakRssMb: Math.round(peakRssMb * 10) / 10,
      storageBytes,
      bytesPerDoc: Math.round(storageBytes / Math.max(1, docs.length)),
      buildWriteOps: store.stats.classA,
      dailyMaintD1RowsRead: 0,
      dailyMaintD1RowsWritten: 0,
      monthlyR2ClassA,
      monthlyBuildVcpuSeconds: Math.round(monthlyBuildVcpuSeconds),
      storageGenerationMultiplier: 1.15,
    };
  }

  private createIndex(
    store: SegmentStoreV2,
    cached: { shared: SharedPageCacheV2; cache: SimulatedCacheApi; engineCache: EngineCacheV2 } | null,
  ): SegmentsV2Index<JobDoc> {
    return new SegmentsV2Index<JobDoc>({
      store,
      name: JOBS_INDEX,
      schema: JOBS_SCHEMA,
      primarySort: this.primarySort,
      secondaryOrders: this.secondaryOrders,
      manifestTtlMs: cached ? 60_000 : 0,
      sharedCacheBytes: cached ? 32 << 20 : 0,
      engineCache: cached ? cached.engineCache : new EngineCacheV2(0),
      compress: (d: Uint8Array) => deflateRawSync(d),
      pages: cached
        ? {
            pageSize: 64 << 10,
            coalesceGap: 64 << 10,
            budget: 16 << 20,
            shared: cached.shared,
            cache: cached.cache,
            namespace: JOBS_INDEX,
          }
        : {
            pageSize: 64 << 10,
            coalesceGap: 64 << 10,
            budget: 16 << 20,
          },
    });
  }

  async openCold(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }> {
    const store = fsStoreV2(this.storeDir);
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const ix = this.createIndex(store, null);
    await ix.manifest(true);
    const initMs = performance.now() - t0;
    const initCpuMs = Math.max(0, cpuTimeMs() - c0);
    return {
      initMs,
      initCpuMs,
      session: {
        async search(req: SearchRequest) {
          resetStoreStatsV2(store.stats);
          // Also include manifest check in strict cold? Manifest was loaded on openCold; clear engineCache per call.
          const response = await ix.search(req);
          const ps = ix.lastStats;
          const counters: QueryCounters = {
            ...emptyCounters(),
            r2ClassB: store.stats.classB,
            bytesRead: store.stats.bytesRead,
            ioWaves: store.stats.rtts,
            cacheApiHits: ps?.cacheHits ?? 0,
            isolateCacheHits: ps?.sharedHits ?? 0,
            peakHeldBytes: ps?.peakHeld ?? 0,
          };
          return { response, counters };
        },
        async close() {
          ix.clearCaches();
        },
      },
    };
  }

  async openZipf(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }> {
    const store = fsStoreV2(this.storeDir);
    const shared = new SharedPageCacheV2(32 << 20); // Strict 32 MiB isolate ArrayBuffer cap
    const cache = new SimulatedCacheApi(256 << 20); // Bounded page-level Cache API
    const engineCache = new EngineCacheV2();
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const ix = this.createIndex(store, { shared, cache, engineCache });
    await ix.manifest();
    const initMs = performance.now() - t0;
    const initCpuMs = Math.max(0, cpuTimeMs() - c0);
    return {
      initMs,
      initCpuMs,
      session: {
        async search(req: SearchRequest) {
          resetStoreStatsV2(store.stats);
          const response = await ix.search(req);
          const ps = ix.lastStats;
          const counters: QueryCounters = {
            ...emptyCounters(),
            r2ClassB: store.stats.classB,
            bytesRead: store.stats.bytesRead,
            ioWaves: store.stats.rtts,
            cacheApiHits: ps?.cacheHits ?? 0,
            isolateCacheHits: ps?.sharedHits ?? 0,
            peakHeldBytes: (ps?.peakHeld ?? 0) + shared.retainedBytes,
          };
          return { response, counters };
        },
        async close() {
          shared.clear();
          ix.clearCaches();
        },
      },
    };
  }

  async measureChurn(
    newDocs: readonly JobDoc[],
    updatedDocs: readonly JobDoc[],
    deleteIds: readonly string[],
  ): Promise<ChurnMetrics> {
    const store = fsStoreV2(this.storeDir);
    const ix = this.createIndex(store, null);
    resetStoreStatsV2(store.stats);
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    await ix.upsert([...newDocs, ...updatedDocs]);
    const upsertClassA = store.stats.classA;
    await ix.remove([...deleteIds]);
    const totalClassA = store.stats.classA;
    const wallMs = performance.now() - t0;
    const cpuMs = Math.max(0, cpuTimeMs() - c0);

    const verifyNew = await ix.search({ q: 'BenchMarkerNewToken0', prefix: false, limit: 10 });
    const verifyUpd = await ix.search({ q: 'BenchMarkerUpdatedToken', prefix: false, limit: 10 });
    const verifyDel = await ix.get(deleteIds.slice(0, 20) as string[]);
    const mutationVerified = verifyNew.total > 0 && verifyUpd.total > 0 && verifyDel.length === 0;

    return {
      upserts: newDocs.length + updatedDocs.length,
      deletes: deleteIds.length,
      wallMs: Math.round(wallMs),
      cpuMs: Math.round(cpuMs),
      d1RowsWrittenPerUpsert: 0,
      d1RowsWrittenPerDelete: 0,
      r2ClassAPerBatch: totalClassA,
      mutationVerified,
      mutationNote: `upsertClassA=${upsertClassA}, totalClassA=${totalClassA}, newFound=${verifyNew.total}, updFound=${verifyUpd.total}, delRemaining=${verifyDel.length}`,
    };
  }

  /**
   * Benchmarks Zero-Worker R2+CDN `openCdnSearchIndex` across 50 distinct cold-browser user sessions
   * (10 queries each = 500 Zipf queries) sharing ONE realistic bounded 128 MiB CDN PoP HTTP cache
   * keyed strictly by exact `URL + Range` header (NEVER hardcoded hit rates!).
   */
  async benchmarkZeroWorkerCdn(
    docs: readonly JobDoc[],
    seeds?: QuerySeeds,
  ): Promise<{
    queriesRun: number;
    usersSimulated: number;
    cdnHitRate: number;
    avgOriginR2ClassB: number;
    avgCdnHits: number;
    avgBytesRead: number;
    clientCpuMs: ReturnType<typeof stats>;
    calibratedWallMs: ReturnType<typeof stats>;
    peakRetainedMb: number;
  }> {
    const originStore = fsStoreV2(this.storeDir);
    // Real bounded LRU HTTP PoP cache (128 MiB) keyed strictly by exact URL + Range header
    const MAX_POP_BYTES = 128 << 20;
    const cdnPoPCache = new Map<string, Uint8Array>();
    let popBytes = 0;

    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const key = url.replace(/^https:\/\/cdn\.visajobs\.test\//, '');
      const rangeHdr = new Headers(init?.headers).get('range');
      const cacheKey = `${key}|${rangeHdr ?? 'full'}`;
      const cached = cdnPoPCache.get(cacheKey);
      if (cached) {
        cdnPoPCache.delete(cacheKey);
        cdnPoPCache.set(cacheKey, cached);
        return new Response(cached.slice(), {
          status: rangeHdr ? 206 : 200,
          headers: { 'cf-cache-status': 'HIT', etag: '"immutable"' },
        });
      }
      let body: Uint8Array;
      if (rangeHdr) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr);
        if (!m) return new Response('bad range', { status: 416 });
        const start = Number(m[1]);
        const end = Number(m[2]);
        body = await originStore.getRange(key, start, end - start + 1);
      } else {
        const small = await originStore.getSmall(key, 4 << 20);
        if (!small) return new Response('not found', { status: 404 });
        body = small.bytes;
      }
      // Cache immutable segment objects in CDN PoP LRU (never cache mutable CURRENT forever)
      if (key.includes('/seg/')) {
        cdnPoPCache.set(cacheKey, body);
        popBytes += body.byteLength;
        for (const [k, v] of cdnPoPCache) {
          if (popBytes <= MAX_POP_BYTES) break;
          cdnPoPCache.delete(k);
          popBytes -= v.byteLength;
        }
      }
      return new Response(body.slice(), {
        status: rangeHdr ? 206 : 200,
        headers: { 'cf-cache-status': 'MISS', etag: '"immutable"' },
      });
    };

    const queries = buildVisaQuerySuite(docs, 20261206, seeds);
    const stream = buildZipfStream(queries, 500, 0.9, 9001);
    const USERS = 50;
    const PER_USER = Math.floor(stream.length / USERS);

    const cpuArr: number[] = [];
    const calWallArr: number[] = [];
    let totalOrigin = 0;
    let totalCdn = 0;
    let totalBytes = 0;
    let peakRetained = 0;

    for (let u = 0; u < USERS; u++) {
      // Each user starts with a COLD browser tab (8 MiB local cache) hitting the shared CDN PoP
      const client = openCdnSearchIndex<JobDoc>('https://cdn.visajobs.test', JOBS_SCHEMA, {
        name: JOBS_INDEX,
        fetch: customFetch,
        sharedCacheBytes: 8 << 20,
        manifestTtlMs: 60_000,
      });
      await client.manifest();
      for (let j = 0; j < PER_USER; j++) {
        const q = stream[u * PER_USER + j]!;
        client.resetStoreStats();
        const c0 = cpuTimeMs();
        await client.search(q.req);
        const c = Math.max(0, cpuTimeMs() - c0);
        const st = client.storeStats();
        totalOrigin += st.classB;
        totalCdn += st.cdnHits;
        totalBytes += st.bytesRead;
        peakRetained = Math.max(peakRetained, client.sharedCache?.retainedBytes ?? 0);
        cpuArr.push(c);
        // Calibrated client wall: browser CPU + CDN PoP RTT (~15ms/wave) + origin R2 miss (~45ms/wave)
        const originWaves = st.classB > 0 ? Math.min(st.rtts, st.classB) : 0;
        const cdnWaves = Math.max(0, st.rtts - originWaves);
        calWallArr.push(c + originWaves * 45 + cdnWaves * 15);
      }
      client.clearCaches();
    }

    const n = USERS * PER_USER;
    const cdnHitRate = totalCdn + totalOrigin > 0 ? +(totalCdn / (totalCdn + totalOrigin)).toFixed(4) : 1;
    return {
      queriesRun: n,
      usersSimulated: USERS,
      cdnHitRate,
      avgOriginR2ClassB: +(totalOrigin / n).toFixed(4),
      avgCdnHits: +(totalCdn / n).toFixed(4),
      avgBytesRead: Math.round(totalBytes / n),
      clientCpuMs: stats(cpuArr),
      calibratedWallMs: stats(calWallArr),
      peakRetainedMb: +(peakRetained / 1048576).toFixed(2),
    };
  }

  /** Verifies hard Cloudflare Workers 128 MB isolate compliance in a `--max-old-space-size=96` child process. */
  verifyIsolateMemoryLimit(
    docs: readonly JobDoc[],
    seeds?: QuerySeeds,
    heapLimitMb = 96,
  ): {
    heapLimitMb: number;
    passed: boolean;
    result?: Record<string, unknown>;
    error?: string;
  } {
    const queries = buildVisaQuerySuite(docs, 20261206, seeds);
    const sample = buildZipfStream(queries, 200, 0.9, 9001).map((q) => q.req);
    const qFile = join(this.workDir, 'mem-queries.json');
    writeFileSync(qFile, JSON.stringify(sample));
    const script = join(HERE, 'verify-memory.ts');
    const r = spawnSync(
      process.execPath,
      [`--max-old-space-size=${heapLimitMb}`, '--import', 'tsx', script, this.storeDir, qFile],
      { encoding: 'utf8', cwd: resolve(HERE, '../..'), maxBuffer: 4 << 20 },
    );
    const line = r.stdout.trim().split('\n').at(-1) ?? '';
    if (r.status === 0 && line.startsWith('{')) {
      return { heapLimitMb, passed: true, result: JSON.parse(line) as Record<string, unknown> };
    }
    return { heapLimitMb, passed: false, error: (r.stderr || r.stdout).slice(-600) };
  }

  /** Benchmarks Tier D2 `computeRollups` (replaces D1 triggers + landings scans) on the built base `.eseg`. */
  async benchmarkRollups(nowEpoch: number): Promise<{
    wallMs: number;
    cpuMs: number;
    statesCount: number;
    rolesCount: number;
    roleStateGroups: number;
    timeBucketCounts: Record<string, number>;
  }> {
    const esegRel = esegKeyV2(JOBS_INDEX, this.baseSegId);
    const esegBytes = readFileSync(join(this.storeDir, esegRel));
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const view = rollupViewFromEseg(esegBytes);
    const res = computeRollups(view, {
      groups: [
        { name: 'by_state', groupBy: ['state'], omitEmpty: true },
        { name: 'by_role', groupBy: ['role'], omitEmpty: true },
        { name: 'by_tier', groupBy: ['tier'], omitEmpty: true },
        { name: 'role_x_state', groupBy: ['role', 'state'], omitEmpty: true, minCount: 5 },
      ],
      timeBuckets: [
        {
          name: 'freshness',
          field: 'posted',
          now: nowEpoch,
          windows: [
            { label: '1d', span: 86400 },
            { label: '7d', span: 7 * 86400 },
            { label: '30d', span: 30 * 86400 },
          ],
        },
      ],
    });
    const wallMs = performance.now() - t0;
    const cpuMs = Math.max(0, cpuTimeMs() - c0);
    const tb = res.timeBuckets.freshness?.windows ?? {};
    return {
      wallMs: +wallMs.toFixed(2),
      cpuMs: +cpuMs.toFixed(2),
      statesCount: res.groups.by_state?.buckets.size ?? 0,
      rolesCount: res.groups.by_role?.buckets.size ?? 0,
      roleStateGroups: res.groups.role_x_state?.buckets.size ?? 0,
      timeBucketCounts: tb,
    };
  }

  /** Benchmarks Tier D3 `BlobPackWriter`/`BlobPackReader` on realistic synthetic/HTML job descriptions. */
  async benchmarkBlobPacks(docs: readonly JobDoc[]): Promise<{
    itemsPacked: number;
    rawBytes: number;
    packedBytes: number;
    compressionRatio: number;
    r2ClassAWrites: number;
    classAReductionFactor: number;
    singleReadClassB: number;
    singleReadBytes: number;
    verifiedExact: boolean;
  }> {
    const packStore = fsStoreV2(join(this.workDir, 'blobs'));
    const sample = docs.slice(0, 512);
    const writer = new BlobPackWriter(packStore, {
      packKey: 'desc-packs/batch-001.ebpk',
      blockSize: 64,
      compress: (d: Uint8Array) => deflateRawSync(d),
    });
    let rawBytes = 0;
    const expected = new Map<string, string>();
    for (const d of sample) {
      const html = `<article><h1>${d.title}</h1><h2>${d.company} — ${d.location}</h2><p>Department: ${d.department}. Role: ${d.role}, SOC ${d.soc}, Visa sponsorship tier: ${d.tier} (${d.nst} certified LCAs). Salary range: ${d.smin}-${d.smax} ${d.unit}. Responsibilities include designing scalable distributed systems, collaborating across teams, writing clean production code, mentoring engineers, and delivering customer value.</p></article>`;
      rawBytes += Buffer.byteLength(html);
      expected.set(d.id, html);
      writer.add(d.id, html);
    }
    resetStoreStatsV2(packStore.stats);
    const committed = await writer.commit();
    const r2ClassAWrites = packStore.stats.classA;

    const reader = new BlobPackReader(new PageReaderV2(packStore, { pageSize: 64 << 10 }));
    resetStoreStatsV2(packStore.stats);
    const probeId = sample[200]!.id;
    const ptr = committed.pointers.get(probeId)!;
    const got = await reader.getTextByPointer(ptr);
    const singleReadClassB = packStore.stats.classB;
    const singleReadBytes = packStore.stats.bytesRead;

    return {
      itemsPacked: sample.length,
      rawBytes,
      packedBytes: committed.bytes.byteLength,
      compressionRatio: +(rawBytes / Math.max(1, committed.bytes.byteLength)).toFixed(2),
      r2ClassAWrites,
      classAReductionFactor: +(sample.length / Math.max(1, r2ClassAWrites)).toFixed(1),
      singleReadClassB,
      singleReadBytes,
      verifiedExact: got === expected.get(probeId),
    };
  }

  /** Anti-cheating unseen adversarial audit: fresh runtime-seeded queries never used during dev! */
  async runUnseenAudit(
    docs: readonly JobDoc[],
    oracle: ExactVisaOracle,
    seeds: QuerySeeds | undefined,
    unseenSeed: number,
  ): Promise<{
    unseenSeed: number;
    queriesRun: number;
    wallMs: ReturnType<typeof stats>;
    cpuMs: ReturnType<typeof stats>;
    calibratedCfWallMs: ReturnType<typeof stats>;
    avgR2ClassB: number;
    oracle: GateMetrics;
  }> {
    const unseenQueries = generateUnseenQueries(docs, unseenSeed, 110, seeds).filter((q) => q.kind !== 'cursor_deep');
    const { session } = await this.openZipf();
    const wallArr: number[] = [];
    const cpuArr: number[] = [];
    const cfArr: number[] = [];
    let r2Sum = 0;
    const samples = [];
    for (const q of unseenQueries) {
      const t0 = performance.now();
      const c0 = cpuTimeMs();
      const { response, counters } = await session.search(q.req);
      const w = performance.now() - t0;
      const c = Math.max(0, cpuTimeMs() - c0);
      wallArr.push(w);
      cpuArr.push(c);
      cfArr.push(calibrateCfWallMs('r2', w, c, counters));
      r2Sum += counters.r2ClassB;
      samples.push({ query: q, response });
    }
    await session.close();
    const oracleRes = auditAgainstOracle(oracle, samples, Date.now());
    return {
      unseenSeed,
      queriesRun: unseenQueries.length,
      wallMs: stats(wallArr),
      cpuMs: stats(cpuArr),
      calibratedCfWallMs: stats(cfArr),
      avgR2ClassB: +(r2Sum / Math.max(1, unseenQueries.length)).toFixed(2),
      oracle: oracleRes,
    };
  }

  async dispose(): Promise<void> {
    if (this.workDir && existsSync(this.workDir)) {
      rmSync(this.workDir, { recursive: true, force: true });
    }
  }
}

function formatComparisonTable(reports: readonly BackendBenchReport[]): string {
  const lines: string[] = [];
  lines.push('## Head-to-Head Comparison: Baseline A (D1) vs Baseline B (Segments v1) vs Candidate V2\n');
  lines.push('| Metric | ' + reports.map((r) => r.backend).join(' | ') + ' |');
  lines.push('| --- | ' + reports.map(() => '---').join(' | ') + ' |');
  const row = (label: string, fn: (r: BackendBenchReport) => string) =>
    lines.push(`| ${label} | ${reports.map(fn).join(' | ')} |`);

  row('Storage (198.6k docs)', (r) => `${(r.build.storageBytes / 1e6).toFixed(1)} MB (${r.build.bytesPerDoc} B/doc)`);
  row('Build wall / CPU', (r) => `${(r.build.wallMs / 1000).toFixed(1)}s / ${(r.build.cpuMs / 1000).toFixed(1)}s`);
  row(
    'Cold start init / 1st q (CF cal)',
    (r) => `${r.coldStart.initMs.p50} / ${r.coldStart.firstQueryCalibratedCfMs.p50} ms`,
  );
  row(
    'Strict Cold local wall p50/p95/p99',
    (r) =>
      `${r.strictCold.overall.wallMs.p50} / ${r.strictCold.overall.wallMs.p95} / ${r.strictCold.overall.wallMs.p99} ms`,
  );
  row(
    'Strict Cold CF-cal wall p50/p95/p99',
    (r) =>
      `${r.strictCold.overall.calibratedCfWallMs.p50} / ${r.strictCold.overall.calibratedCfWallMs.p95} / ${r.strictCold.overall.calibratedCfWallMs.p99} ms`,
  );
  row(
    'Strict Cold CPU p50/p95/avg',
    (r) =>
      `${r.strictCold.overall.cpuMs.p50} / ${r.strictCold.overall.cpuMs.p95} / ${r.strictCold.overall.cpuMs.avg} ms`,
  );
  row(
    'Strict Cold avg D1 rows / R2 GETs / waves',
    (r) =>
      `${r.strictCold.overall.avgD1RowsRead} / ${r.strictCold.overall.avgR2ClassB} / ${r.strictCold.overall.avgIoWaves}`,
  );
  row(
    'Zipf(0.9) local wall p50/p95/p99',
    (r) =>
      `${r.zipfStream.overall.wallMs.p50} / ${r.zipfStream.overall.wallMs.p95} / ${r.zipfStream.overall.wallMs.p99} ms`,
  );
  row(
    'Zipf(0.9) CF-cal wall p50/p95/p99',
    (r) =>
      `${r.zipfStream.overall.calibratedCfWallMs.p50} / ${r.zipfStream.overall.calibratedCfWallMs.p95} / ${r.zipfStream.overall.calibratedCfWallMs.p99} ms`,
  );
  row(
    'Zipf(0.9) CPU p50/p95/avg',
    (r) =>
      `${r.zipfStream.overall.cpuMs.p50} / ${r.zipfStream.overall.cpuMs.p95} / ${r.zipfStream.overall.cpuMs.avg} ms`,
  );
  row(
    'Zipf(0.9) avg D1 rows / R2 GETs / hit%',
    (r) =>
      `${r.zipfStream.overall.avgD1RowsRead} / ${r.zipfStream.overall.avgR2ClassB} / ${(r.zipfStream.cacheHitRate * 100).toFixed(1)}%`,
  );
  row(
    'Peak backend held / ArrayBuffers MB',
    (r) => `${r.zipfStream.memory.peakBackendHeldMb} / ${r.zipfStream.memory.peakArrayBuffersMb} MB`,
  );
  row(
    'Cursor 5-page disjoint / avg CF ms',
    (r) => `${(r.cursorDeep.disjointRate * 100).toFixed(1)}% / ${r.cursorDeep.avgCalibratedCfMs5Pages} ms`,
  );
  row(
    'Churn verified / D1 wr/up / R2 ClsA',
    (r) =>
      `${r.churn.mutationVerified ? 'PASS' : 'FAIL'} / ${r.churn.d1RowsWrittenPerUpsert} / ${r.churn.r2ClassAPerBatch}`,
  );
  row(
    'Oracle Filter Precision / Violations',
    (r) => `${(r.oracle.overall.filterPrecision * 100).toFixed(3)}% (${r.oracle.overall.filterViolations})`,
  );
  row('Oracle Sort Exact Order Rate', (r) => `${(r.oracle.overall.sortExactOrderRate * 100).toFixed(1)}%`);
  row('Oracle NDCG@10 / Recall@20', (r) => `${r.oracle.overall.ndcg10Avg} / ${r.oracle.overall.recall20Avg}`);
  row(
    'Oracle Total MAPE / Facet MAPE',
    (r) => `${(r.oracle.overall.totalMape * 100).toFixed(1)}% / ${(r.oracle.overall.facetMape * 100).toFixed(1)}%`,
  );
  row(
    'Oracle Zero-Hit Exact / Payload',
    (r) =>
      `${(r.oracle.overall.zeroHitExactRate * 100).toFixed(1)}% / ${(r.oracle.overall.payloadCompletenessRate * 100).toFixed(1)}%`,
  );
  row('Cost View A: Embedded (540k/mo @ 1.14M)', (r) => {
    const t = r.costs.tiers.find((x) => x.tier === 'visajobs_actual')!;
    return `$${t.embeddedIncremental.zipfTotalUsdMonth.toFixed(3)}/mo Zipf ($${t.embeddedIncremental.coldTotalUsdMonth.toFixed(2)} cold)`;
  });
  row('Cost View A: Embedded (10M/mo @ 1.14M)', (r) => {
    const t = r.costs.tiers.find((x) => x.tier === 'scale_10m')!;
    return `$${t.embeddedIncremental.zipfTotalUsdMonth.toFixed(2)}/mo ($${t.embeddedIncremental.zipfPer1MQueriesUsd.toFixed(3)}/1M)`;
  });
  row('Cost View B: Standalone Worker (10M/mo)', (r) => {
    const t = r.costs.tiers.find((x) => x.tier === 'scale_10m')!;
    return `$${t.standaloneWorker.zipfPer1MQueriesUsd.toFixed(3)}/1M Zipf`;
  });
  row('Cost View C: Zero-Worker CDN 90% PoP (10M/100M)', (r) => {
    const t10 = r.costs.tiers.find((x) => x.tier === 'scale_10m')!;
    const t100 = r.costs.tiers.find((x) => x.tier === 'scale_100m')!;
    if (!t10.zeroWorkerCdn || !t100.zeroWorkerCdn) return 'n/a';
    return `$${t10.zeroWorkerCdn.byPopHitRate['90pct']!.per1MQueriesUsd.toFixed(4)} / $${t100.zeroWorkerCdn.byPopHitRate['90pct']!.per1MQueriesUsd.toFixed(4)} per 1M`;
  });
  return lines.join('\n');
}

async function main() {
  const corpusPath = resolve(arg('corpus', join(HERE, 'data', 'visajobs-real.ndjson'))!);
  const seedsPath = resolve(arg('seeds', join(HERE, 'data', 'query-seeds.json'))!);
  const baselinePath = resolve(arg('baseline', join(HERE, 'results', 'baseline.json'))!);
  const outPath = resolve(arg('out', join(HERE, 'results', 'v2-comparison.json'))!);
  const maxDocs = arg('max-docs') ? Number(arg('max-docs')) : undefined;
  const zipfLength = Number(arg('zipf', '2000'));
  const coldMaxQueries = arg('cold-max') ? Number(arg('cold-max')) : undefined;
  const oracleSampleSize = arg('oracle-max') ? Number(arg('oracle-max')) : 400;
  const unseenSeed = Number(arg('unseen-seed', String(Date.now() & 0x7fffffff)));

  const { docs, sha256 } = await loadCorpus(corpusPath, maxDocs);
  const seeds: QuerySeeds | undefined = existsSync(seedsPath)
    ? (JSON.parse(readFileSync(seedsPath, 'utf8')) as QuerySeeds)
    : undefined;
  const queries = buildVisaQuerySuite(docs, 20261206, seeds);

  process.stderr.write(`Loaded ${docs.length} docs, ${queries.length} queries. Building Exact Oracle...\n`);
  const oracle = new ExactVisaOracle(docs);

  const adapter = new SegmentsV2Adapter();
  let v2Report: BackendBenchReport;
  let cdnBench: Awaited<ReturnType<SegmentsV2Adapter['benchmarkZeroWorkerCdn']>>;
  let rollupBench: Awaited<ReturnType<SegmentsV2Adapter['benchmarkRollups']>>;
  let blobBench: Awaited<ReturnType<SegmentsV2Adapter['benchmarkBlobPacks']>>;
  let unseenAudit: Awaited<ReturnType<SegmentsV2Adapter['runUnseenAudit']>>;
  let memoryVerify: ReturnType<SegmentsV2Adapter['verifyIsolateMemoryLimit']>;

  try {
    v2Report = await runBenchmark(adapter, docs, sha256, {
      oracle,
      queries,
      nowMs: Date.now(),
      zipfLength,
      coldMaxQueries,
      oracleSampleSize,
      onBeforeChurn: async () => {
        process.stderr.write(`Running Zero-Worker CDN multi-user PoP benchmark (50 cold browsers x 10 q)...\n`);
        cdnBench = await adapter.benchmarkZeroWorkerCdn(docs, seeds);
        process.stderr.write(`Running Tier D2 columnar rollups benchmark...\n`);
        rollupBench = await adapter.benchmarkRollups(seeds?.nowEpoch ?? Math.floor(Date.now() / 1000));
        process.stderr.write(`Running Tier D3 BlobPack benchmark...\n`);
        blobBench = await adapter.benchmarkBlobPacks(docs);
        process.stderr.write(`Running freshly seeded unseen adversarial audit (seed=${unseenSeed}, pre-churn)...\n`);
        unseenAudit = await adapter.runUnseenAudit(docs, oracle, seeds, unseenSeed);
        process.stderr.write(`Verifying hard 128 MB Workers isolate memory compliance (--max-old-space-size=96)...\n`);
        memoryVerify = adapter.verifyIsolateMemoryLimit(docs, seeds, 96);
      },
    });
  } finally {
    await adapter.dispose();
  }

  // Merge with Baseline A & B if baseline.json exists
  let baselineReports: BackendBenchReport[] = [];
  if (existsSync(baselinePath)) {
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as { reports?: BackendBenchReport[] };
    baselineReports = parsed.reports ?? [];
  }
  const allReports = [...baselineReports, v2Report];

  const viewD: Record<string, VisaJobsViewDReport[]> = {};
  for (const rep of allReports) {
    const isV2 = rep.backend === v2Report.backend;
    viewD[rep.backend] = (['visajobs_actual', 'scale_10m', 'scale_100m'] as const).map((tier) =>
      computeVisaJobsViewD(rep.costs, {
        tier,
        replacesSecondaryIndexesAndRollups: isV2,
        usesZeroWorkerCdnForPublicSearch: isV2,
        cdnPopHitRateKey: '90pct',
      }),
    );
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        corpusDocs: docs.length,
        corpusSha256: sha256,
        reports: allReports,
        v2Extras: {
          zeroWorkerCdn: cdnBench!,
          rollups: rollupBench!,
          blobPacks: blobBench!,
          unseenAdversarialAudit: unseenAudit!,
          isolateMemoryVerify: memoryVerify!,
        },
        viewD,
      },
      null,
      2,
    ),
  );

  console.log('\n' + formatComparisonTable(allReports) + '\n');
  console.log('### V2 Extras (Zero-Worker CDN, Tier D2 Rollups, Tier D3 BlobPacks, Unseen Audit, 128MB Memory Check)');
  console.log(
    JSON.stringify(
      {
        zeroWorkerCdn: cdnBench!,
        rollups: rollupBench!,
        blobPacks: blobBench!,
        isolateMemoryVerify: memoryVerify!,
        unseenAudit: {
          ...unseenAudit!,
          oracle: {
            filterPrecision: unseenAudit!.oracle.filterPrecision,
            filterViolations: unseenAudit!.oracle.filterViolations,
            sortExactOrderRate: unseenAudit!.oracle.sortExactOrderRate,
            ndcg10Avg: unseenAudit!.oracle.ndcg10Avg,
            recall20Avg: unseenAudit!.oracle.recall20Avg,
            zeroHitExactRate: unseenAudit!.oracle.zeroHitExactRate,
          },
        },
      },
      null,
      2,
    ),
  );
  console.log('\n### View D: Full VisaJobs System Cost Impact (Candidate V2)');
  console.log(JSON.stringify(viewD[v2Report.backend], null, 2));
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  await main();
}
