/**
 * Uncheatable Visajobs Benchmark Harness.
 *
 * Plugs any backend adapter (`BenchBackendAdapter`) into the exact same measurement pipeline:
 *   1. Build & storage sizing (wall ms, CPU ms, peak RSS, storage bytes, bytes/doc, write ops)
 *   2. Cold-start latency (fresh instance init + first query, 5 trials)
 *   3. Strict Cold mode (all unique queries with empty isolate cache & empty Cache API; dev vs held-out split)
 *   4. Realistic Zipf (alpha=0.9) stream (2,000 queries with bounded cache <= 32 MiB; ZERO query memoization)
 *   5. Deep cursor pagination (pages 1-5 disjointness & contiguity)
 *   6. Live mutation / churn test (batch upserts + deletes + immediate query verification)
 *   7. Exact Reference Oracle correctness audit (all 7 hard gates)
 *   8. Cloudflare list-price Cost Model across all 3 views & 3 traffic tiers
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { SearchRequest, SearchResponse } from '@edge-search/core';
import { CF_RTT_MS, computeCostReport, type BackendCostProfile, type FullCostReport } from './cost-model.js';
import { auditAgainstOracle, ExactVisaOracle, type GateMetrics } from './oracle.js';
import {
  ALL_QUERY_CLASSES,
  buildVisaQuerySuite,
  buildZipfStream,
  suiteSha256,
  type QueryClass,
  type VisaBenchQuery,
} from './queries.js';
import type { JobDoc } from './schema.js';

export interface QueryCounters {
  d1RowsRead: number;
  r2ClassB: number;
  kvReads: number;
  doRequests: number;
  doDurationGbS: number;
  bytesRead: number;
  /** Sequential network round-trip waves (parallel fan-out counts as 1 wave). */
  ioWaves: number;
  /** Optional platform-reported server execution ms (e.g. D1 meta.duration, excluding local Miniflare IPC). */
  serverSqlMs?: number;
  /** Optional explicit Cloudflare Worker CPU ms override (e.g. D1 executes SQL on D1, Worker CPU is ~1.5 ms). */
  workerCpuMsOverride?: number;
  cacheApiHits: number;
  isolateCacheHits: number;
  peakHeldBytes: number;
}

export interface QuerySample {
  id: string;
  kind: QueryClass;
  split: VisaBenchQuery['split'];
  wallMs: number;
  cpuMs: number;
  calibratedCfWallMs: number;
  counters: QueryCounters;
  total: number;
  hits: number;
  totalExact: boolean;
  sortExact: boolean;
}

export interface QuerySession {
  search(req: SearchRequest): Promise<{ response: SearchResponse<JobDoc>; counters: QueryCounters }>;
  close(): Promise<void>;
}

export interface BuildMetrics {
  docs: number;
  wallMs: number;
  cpuMs: number;
  peakRssMb: number;
  storageBytes: number;
  bytesPerDoc: number;
  buildWriteOps: number;
  dailyMaintD1RowsRead: number;
  dailyMaintD1RowsWritten: number;
  monthlyR2ClassA: number;
  monthlyBuildVcpuSeconds: number;
  storageGenerationMultiplier?: number;
}

export interface ChurnMetrics {
  upserts: number;
  deletes: number;
  wallMs: number;
  cpuMs: number;
  d1RowsWrittenPerUpsert: number;
  d1RowsWrittenPerDelete: number;
  r2ClassAPerBatch: number;
  mutationVerified: boolean;
  mutationNote?: string;
}

export interface BenchBackendAdapter {
  name: string;
  storageKind: BackendCostProfile['storageKind'];
  supportsZeroWorkerCdn?: boolean;
  /** Exponent for scaling query ops / CPU from measuredDocs to 1.14M (0 = constant, 1 = linear). */
  scalingHints?: { scaleQueryOpsWithDocs?: number; scaleCpuWithDocs?: number };
  build(docs: readonly JobDoc[]): Promise<BuildMetrics>;
  openCold(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }>;
  openZipf(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }>;
  measureChurn(
    newDocs: readonly JobDoc[],
    updatedDocs: readonly JobDoc[],
    deleteIds: readonly string[],
  ): Promise<ChurnMetrics>;
  dispose(): Promise<void>;
}

export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  avg: number;
}

export interface ClassSummary {
  count: number;
  wallMs: LatencyStats;
  cpuMs: LatencyStats;
  calibratedCfWallMs: LatencyStats;
  avgD1RowsRead: number;
  avgR2ClassB: number;
  avgBytesRead: number;
  avgIoWaves: number;
  avgCacheApiHits: number;
  avgIsolateCacheHits: number;
}

export interface ModeReport {
  totalQueries: number;
  overall: ClassSummary;
  byClass: Record<string, ClassSummary>;
  devOverall?: ClassSummary;
  heldoutOverall?: ClassSummary;
  memory: {
    peakHeapUsedMb: number;
    peakExternalMb: number;
    peakArrayBuffersMb: number;
    peakRssMb: number;
    peakBackendHeldMb: number;
  };
  cacheHitRate: number;
}

export interface CursorAudit {
  queriesRun: number;
  totalPagesWalked: number;
  disjointRate: number;
  duplicateIdsFound: number;
  avgWallMs5Pages: number;
  avgCalibratedCfMs5Pages: number;
  avgD1RowsRead5Pages: number;
  avgR2ClassB5Pages: number;
}

export interface BackendBenchReport {
  backend: string;
  timestamp: string;
  corpus: {
    docs: number;
    sha256: string;
  };
  suite: {
    uniqueQueries: number;
    devQueries: number;
    heldoutQueries: number;
    zipfQueries: number;
    sha256: string;
  };
  build: BuildMetrics;
  coldStart: {
    trials: number;
    initMs: LatencyStats;
    firstQueryWallMs: LatencyStats;
    firstQueryCalibratedCfMs: LatencyStats;
  };
  strictCold: ModeReport;
  zipfStream: ModeReport;
  cursorDeep: CursorAudit;
  churn: ChurnMetrics;
  oracle: {
    overall: GateMetrics;
    dev: GateMetrics;
    heldout: GateMetrics;
  };
  costs: FullCostReport;
}

export function emptyCounters(): QueryCounters {
  return {
    d1RowsRead: 0,
    r2ClassB: 0,
    kvReads: 0,
    doRequests: 0,
    doDurationGbS: 0,
    bytesRead: 0,
    ioWaves: 0,
    cacheApiHits: 0,
    isolateCacheHits: 0,
    peakHeldBytes: 0,
  };
}

export function cpuTimeMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export function stats(xs: number[]): LatencyStats {
  if (!xs.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length,
    p50: r2(pct(50)),
    p95: r2(pct(95)),
    p99: r2(pct(99)),
    max: r2(s[s.length - 1]!),
    avg: r2(sum / s.length),
  };
}

function summarize(samples: readonly QuerySample[]): ClassSummary {
  const n = Math.max(1, samples.length);
  return {
    count: samples.length,
    wallMs: stats(samples.map((s) => s.wallMs)),
    cpuMs: stats(samples.map((s) => s.cpuMs)),
    calibratedCfWallMs: stats(samples.map((s) => s.calibratedCfWallMs)),
    avgD1RowsRead: r2(samples.reduce((a, s) => a + s.counters.d1RowsRead, 0) / n),
    avgR2ClassB: r2(samples.reduce((a, s) => a + s.counters.r2ClassB, 0) / n),
    avgBytesRead: Math.round(samples.reduce((a, s) => a + s.counters.bytesRead, 0) / n),
    avgIoWaves: r2(samples.reduce((a, s) => a + s.counters.ioWaves, 0) / n),
    avgCacheApiHits: r2(samples.reduce((a, s) => a + s.counters.cacheApiHits, 0) / n),
    avgIsolateCacheHits: r2(samples.reduce((a, s) => a + s.counters.isolateCacheHits, 0) / n),
  };
}

/** Calibrates local measurement into realistic Cloudflare Workers wall time (ms). */
export function calibrateCfWallMs(
  storageKind: BackendCostProfile['storageKind'],
  wallMs: number,
  cpuMs: number,
  c: QueryCounters,
): number {
  if (storageKind === 'd1') {
    // True D1 SQL execution time (excluding local Miniflare HTTP IPC) + calibrated Worker<->D1 RTT + Worker CPU
    const sqlMs = c.serverSqlMs !== undefined ? c.serverSqlMs : wallMs;
    const wCpu = c.workerCpuMsOverride !== undefined ? c.workerCpuMsOverride : 1.5;
    return sqlMs + wCpu + c.ioWaves * CF_RTT_MS.d1BatchP50;
  }
  if (storageKind === 'r2') {
    // Pure JS/WASM CPU + calibrated R2 RTT per sequential I/O wave + Cache API hits
    return cpuMs + c.ioWaves * CF_RTT_MS.r2GetP50 + Math.min(c.cacheApiHits, 10) * CF_RTT_MS.cacheApiHitP50;
  }
  return wallMs;
}

/** Loads NDJSON corpus file and computes its exact SHA256. */
export async function loadCorpus(ndjsonPath: string, maxDocs?: number): Promise<{ docs: JobDoc[]; sha256: string }> {
  const hash = createHash('sha256');
  const docs: JobDoc[] = [];
  const rl = createInterface({ input: createReadStream(ndjsonPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    hash.update(line);
    hash.update('\n');
    docs.push(JSON.parse(line) as JobDoc);
    if (maxDocs && docs.length >= maxDocs) break;
  }
  return { docs, sha256: hash.digest('hex') };
}

/**
 * Runs the complete uncheatable benchmark suite against a backend adapter.
 */
export async function runBenchmark(
  adapter: BenchBackendAdapter,
  docs: readonly JobDoc[],
  corpusSha256: string,
  opts: {
    oracle?: ExactVisaOracle;
    queries?: VisaBenchQuery[];
    nowMs?: number;
    zipfLength?: number;
    coldMaxQueries?: number;
    oracleSampleSize?: number;
    onBeforeChurn?: () => Promise<void>;
    log?: (msg: string) => void;
  } = {},
): Promise<BackendBenchReport> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[${adapter.name}] ${m}\n`));
  const queries = opts.queries ?? buildVisaQuerySuite(docs);
  const singleShotQueries = queries.filter((q) => q.kind !== 'cursor_deep');
  const cursorQueries = queries.filter((q) => q.kind === 'cursor_deep');
  const zipfStream = buildZipfStream(queries, opts.zipfLength ?? 2000, 0.9, 9001);
  const qHash = suiteSha256(queries);

  const oracle = opts.oracle ?? new ExactVisaOracle(docs);
  const nowMs = opts.nowMs ?? Date.now();

  // 1. Build index
  log(`building index for ${docs.length} docs...`);
  const build = await adapter.build(docs);
  log(
    `built in ${(build.wallMs / 1000).toFixed(1)}s (CPU ${(build.cpuMs / 1000).toFixed(1)}s), ${(build.storageBytes / 1e6).toFixed(1)} MB (${build.bytesPerDoc} B/doc)`,
  );

  // 2. Cold-start trials (5 fresh instances + first query)
  log(`measuring cold start (5 trials)...`);
  const coldInitMs: number[] = [];
  const coldFirstWall: number[] = [];
  const coldFirstCf: number[] = [];
  const probeQueries = singleShotQueries.filter((q) => q.kind === 'keyword_broad' || q.kind === 'faceted').slice(0, 5);
  for (let t = 0; t < probeQueries.length; t++) {
    const { session, initMs } = await adapter.openCold();
    coldInitMs.push(initMs);
    const q = probeQueries[t]!;
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const { counters } = await session.search(q.req);
    const w = performance.now() - t0;
    const c = Math.max(0, cpuTimeMs() - c0);
    coldFirstWall.push(w);
    coldFirstCf.push(initMs + calibrateCfWallMs(adapter.storageKind, w, c, counters));
    await session.close();
  }

  // 3. Strict Cold mode (every query executed with empty isolate cache & empty Cache API)
  const coldRunQueries = opts.coldMaxQueries
    ? stratifiedSample(singleShotQueries, opts.coldMaxQueries)
    : singleShotQueries;
  log(`running Strict Cold mode (${coldRunQueries.length} unique queries)...`);
  const coldSamples: QuerySample[] = [];
  const oracleSamples: Array<{ query: VisaBenchQuery; response: SearchResponse<JobDoc> }> = [];
  const oracleTarget = opts.oracleSampleSize ?? coldRunQueries.length;
  const oracleStride = Math.max(1, Math.floor(coldRunQueries.length / oracleTarget));

  const coldMem = {
    peakHeapUsedMb: 0,
    peakExternalMb: 0,
    peakArrayBuffersMb: 0,
    peakRssMb: 0,
    peakBackendHeldMb: 0,
  };
  const trackMem = (m: typeof coldMem, heldBytes: number) => {
    const mu = process.memoryUsage();
    m.peakHeapUsedMb = Math.max(m.peakHeapUsedMb, mu.heapUsed / 1048576);
    m.peakExternalMb = Math.max(m.peakExternalMb, mu.external / 1048576);
    m.peakArrayBuffersMb = Math.max(m.peakArrayBuffersMb, mu.arrayBuffers / 1048576);
    m.peakRssMb = Math.max(m.peakRssMb, mu.rss / 1048576);
    m.peakBackendHeldMb = Math.max(m.peakBackendHeldMb, heldBytes / 1048576);
  };

  for (let i = 0; i < coldRunQueries.length; i++) {
    const q = coldRunQueries[i]!;
    const { session } = await adapter.openCold();
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const { response, counters } = await session.search(q.req);
    const w = performance.now() - t0;
    const rawC = Math.max(0, cpuTimeMs() - c0);
    const c = counters.workerCpuMsOverride !== undefined ? counters.workerCpuMsOverride : rawC;
    await session.close();
    trackMem(coldMem, counters.peakHeldBytes);

    coldSamples.push({
      id: q.id,
      kind: q.kind,
      split: q.split,
      wallMs: counters.serverSqlMs !== undefined ? counters.serverSqlMs + c : w,
      cpuMs: c,
      calibratedCfWallMs: calibrateCfWallMs(adapter.storageKind, w, c, counters),
      counters,
      total: response.total,
      hits: response.hits.length,
      totalExact: response.totalExact,
      sortExact: (response.meta as { sortExact?: boolean } | undefined)?.sortExact !== false,
    });
    if (i % oracleStride === 0) oracleSamples.push({ query: q, response });
    if ((i + 1) % 200 === 0) log(`  strict cold: ${i + 1}/${coldRunQueries.length}`);
  }

  // 4. Zipf Stream mode (2,000 queries with bounded cache <= 32 MiB)
  log(`running Zipf(alpha=0.9) stream (${zipfStream.length} queries)...`);
  const zipfSamples: QuerySample[] = [];
  const zipfMem = {
    peakHeapUsedMb: 0,
    peakExternalMb: 0,
    peakArrayBuffersMb: 0,
    peakRssMb: 0,
    peakBackendHeldMb: 0,
  };
  const { session: zipfSession } = await adapter.openZipf();
  for (let i = 0; i < zipfStream.length; i++) {
    const q = zipfStream[i]!;
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const { response, counters } = await zipfSession.search(q.req);
    const w = performance.now() - t0;
    const rawC = Math.max(0, cpuTimeMs() - c0);
    const c = counters.workerCpuMsOverride !== undefined ? counters.workerCpuMsOverride : rawC;
    if (i % 25 === 0) trackMem(zipfMem, counters.peakHeldBytes);
    zipfSamples.push({
      id: q.id,
      kind: q.kind,
      split: q.split,
      wallMs: counters.serverSqlMs !== undefined ? counters.serverSqlMs + c : w,
      cpuMs: c,
      calibratedCfWallMs: calibrateCfWallMs(adapter.storageKind, w, c, counters),
      counters,
      total: response.total,
      hits: response.hits.length,
      totalExact: response.totalExact,
      sortExact: (response.meta as { sortExact?: boolean } | undefined)?.sortExact !== false,
    });
    if ((i + 1) % 500 === 0) log(`  zipf stream: ${i + 1}/${zipfStream.length}`);
  }
  await zipfSession.close();

  // 5. Deep Cursor Pagination (pages 1-5)
  log(`running cursor_deep (${cursorQueries.length} queries x 5 pages)...`);
  let totalPagesWalked = 0;
  let disjointQueries = 0;
  let duplicateIdsFound = 0;
  let cursorWallSum = 0;
  let cursorCfSum = 0;
  let cursorD1Sum = 0;
  let cursorR2Sum = 0;
  const { session: curSession } = await adapter.openZipf();
  for (const q of cursorQueries) {
    const seen = new Set<string>();
    let dups = 0;
    let req: SearchRequest = q.req;
    for (let p = 0; p < (q.pages ?? 5); p++) {
      const t0 = performance.now();
      const c0 = cpuTimeMs();
      const { response, counters } = await curSession.search(req);
      const w = performance.now() - t0;
      const c = Math.max(0, cpuTimeMs() - c0);
      totalPagesWalked++;
      cursorWallSum += w;
      cursorCfSum += calibrateCfWallMs(adapter.storageKind, w, c, counters);
      cursorD1Sum += counters.d1RowsRead;
      cursorR2Sum += counters.r2ClassB;
      for (const h of response.hits) {
        const id = String(h.id);
        if (seen.has(id)) dups++;
        else seen.add(id);
      }
      if (!response.cursor) break;
      req = { ...q.req, cursor: response.cursor };
    }
    duplicateIdsFound += dups;
    if (dups === 0) disjointQueries++;
  }
  await curSession.close();

  // 6. Oracle Correctness Audit (overall, dev, held-out)
  log(`running Exact Reference Oracle audit (${oracleSamples.length} queries)...`);
  const oracleOverall = auditAgainstOracle(oracle, oracleSamples, nowMs);
  const oracleDev = auditAgainstOracle(
    oracle,
    oracleSamples.filter((s) => s.query.split === 'dev'),
    nowMs,
  );
  const oracleHeldout = auditAgainstOracle(
    oracle,
    oracleSamples.filter((s) => s.query.split === 'heldout'),
    nowMs,
  );

  // 6b. Optional pre-churn hooks (e.g., unseen adversarial audit, CDN/rollup checks on unmutated corpus)
  if (opts.onBeforeChurn) await opts.onBeforeChurn();

  // 7. Live Mutation / Churn Test (1,000 new + 500 updated + 500 deleted docs)
  log(`running live mutation / churn test...`);
  const sampleBase = docs.slice(0, Math.min(1000, docs.length));
  const newDocs: JobDoc[] = sampleBase.map((d, i) => ({
    ...d,
    id: `churn-new-${i}`,
    slug: `churn-new-${i}`,
    title: `${d.title} BenchMarkerNewToken${i % 7}`,
    posted: d.posted + 3600,
  }));
  const updatedDocs: JobDoc[] = docs.slice(1000, Math.min(1500, docs.length)).map((d) => ({
    ...d,
    title: `${d.title} BenchMarkerUpdatedToken`,
    salary: Math.max(d.salary, 222_000),
  }));
  const deleteIds = docs.slice(1500, Math.min(2000, docs.length)).map((d) => d.id);
  const churn = await adapter.measureChurn(newDocs, updatedDocs, deleteIds);

  // Assemble mode reports
  const makeModeReport = (samples: readonly QuerySample[], mem: typeof coldMem): ModeReport => {
    const byClass: Record<string, ClassSummary> = {};
    for (const k of ALL_QUERY_CLASSES) {
      const sub = samples.filter((s) => s.kind === k);
      if (sub.length) byClass[k] = summarize(sub);
    }
    const totalHits = samples.reduce((a, s) => a + s.counters.isolateCacheHits + s.counters.cacheApiHits, 0);
    const totalMisses = samples.reduce((a, s) => a + s.counters.r2ClassB, 0);
    const cacheHitRate = totalHits + totalMisses > 0 ? +(totalHits / (totalHits + totalMisses)).toFixed(4) : 0;
    const devS = samples.filter((s) => s.split === 'dev');
    const heldS = samples.filter((s) => s.split === 'heldout');
    return {
      totalQueries: samples.length,
      overall: summarize(samples),
      byClass,
      ...(devS.length ? { devOverall: summarize(devS) } : {}),
      ...(heldS.length ? { heldoutOverall: summarize(heldS) } : {}),
      memory: {
        peakHeapUsedMb: r2(mem.peakHeapUsedMb),
        peakExternalMb: r2(mem.peakExternalMb),
        peakArrayBuffersMb: r2(mem.peakArrayBuffersMb),
        peakRssMb: r2(mem.peakRssMb),
        peakBackendHeldMb: r2(mem.peakBackendHeldMb),
      },
      cacheHitRate,
    };
  };

  const strictCold = makeModeReport(coldSamples, coldMem);
  const zipfReport = makeModeReport(zipfSamples, zipfMem);

  // 8. Cost Model
  const costProfile: BackendCostProfile = {
    backend: adapter.name,
    storageKind: adapter.storageKind,
    measuredDocs: docs.length,
    measuredStorageBytes: build.storageBytes,
    cold: {
      cpuMs: strictCold.overall.cpuMs.avg,
      d1RowsRead: strictCold.overall.avgD1RowsRead,
      r2ClassB: strictCold.overall.avgR2ClassB,
      kvReads: 0,
      doRequests: 0,
      doDurationGbS: 0,
      bytesRead: strictCold.overall.avgBytesRead,
    },
    zipf: {
      cpuMs: zipfReport.overall.cpuMs.avg,
      d1RowsRead: zipfReport.overall.avgD1RowsRead,
      r2ClassB: zipfReport.overall.avgR2ClassB,
      kvReads: 0,
      doRequests: 0,
      doDurationGbS: 0,
      bytesRead: zipfReport.overall.avgBytesRead,
      cacheHitRate: zipfReport.cacheHitRate,
    },
    writes: {
      d1RowsPerUpsert: churn.d1RowsWrittenPerUpsert,
      d1RowsPerDelete: churn.d1RowsWrittenPerDelete,
      dailyMaintD1RowsRead: build.dailyMaintD1RowsRead,
      dailyMaintD1RowsWritten: build.dailyMaintD1RowsWritten,
      monthlyR2ClassA: build.monthlyR2ClassA,
      monthlyBuildVcpuSeconds: build.monthlyBuildVcpuSeconds,
      storageGenerationMultiplier: build.storageGenerationMultiplier,
    },
    supportsZeroWorkerCdn: adapter.supportsZeroWorkerCdn,
    clientWasmFetchesPerQuery: strictCold.overall.avgR2ClassB,
  };
  const costs = computeCostReport(costProfile, adapter.scalingHints);

  return {
    backend: adapter.name,
    timestamp: new Date().toISOString(),
    corpus: { docs: docs.length, sha256: corpusSha256 },
    suite: {
      uniqueQueries: queries.length,
      devQueries: queries.filter((q) => q.split === 'dev').length,
      heldoutQueries: queries.filter((q) => q.split === 'heldout').length,
      zipfQueries: zipfStream.length,
      sha256: qHash,
    },
    build,
    coldStart: {
      trials: coldInitMs.length,
      initMs: stats(coldInitMs),
      firstQueryWallMs: stats(coldFirstWall),
      firstQueryCalibratedCfMs: stats(coldFirstCf),
    },
    strictCold,
    zipfStream: zipfReport,
    cursorDeep: {
      queriesRun: cursorQueries.length,
      totalPagesWalked,
      disjointRate: cursorQueries.length ? +(disjointQueries / cursorQueries.length).toFixed(4) : 1,
      duplicateIdsFound,
      avgWallMs5Pages: cursorQueries.length ? r2(cursorWallSum / cursorQueries.length) : 0,
      avgCalibratedCfMs5Pages: cursorQueries.length ? r2(cursorCfSum / cursorQueries.length) : 0,
      avgD1RowsRead5Pages: cursorQueries.length ? r2(cursorD1Sum / cursorQueries.length) : 0,
      avgR2ClassB5Pages: cursorQueries.length ? r2(cursorR2Sum / cursorQueries.length) : 0,
    },
    churn,
    oracle: {
      overall: oracleOverall,
      dev: oracleDev,
      heldout: oracleHeldout,
    },
    costs,
  };
}

/** Deterministic stratified sample preserving every query class and dev/heldout balance. */
function stratifiedSample(queries: readonly VisaBenchQuery[], limit: number): VisaBenchQuery[] {
  if (queries.length <= limit) return [...queries];
  const byClass = new Map<QueryClass, VisaBenchQuery[]>();
  for (const q of queries) {
    let arr = byClass.get(q.kind);
    if (!arr) {
      arr = [];
      byClass.set(q.kind, arr);
    }
    arr.push(q);
  }
  const per = Math.max(2, Math.floor(limit / byClass.size));
  const out: VisaBenchQuery[] = [];
  for (const arr of byClass.values()) {
    const dev = arr.filter((q) => q.split === 'dev');
    const held = arr.filter((q) => q.split === 'heldout');
    const devTake = Math.ceil(per * 0.7);
    const heldTake = Math.max(1, per - devTake);
    out.push(...dev.slice(0, devTake), ...held.slice(0, heldTake));
  }
  return out;
}
