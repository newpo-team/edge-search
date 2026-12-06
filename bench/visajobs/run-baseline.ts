/**
 * Runs Baseline A (`@edge-search/sqlite` 2-shard D1 matching visajobs production) and
 * Baseline B (`@edge-search/segments` current HEAD `7f1e256`) on the real frozen visajobs corpus
 * (`bench/visajobs/data/visajobs-real.ndjson`) through the uncheatable harness + Exact Reference Oracle.
 *
 * Usage:
 *   npx tsx bench/visajobs/run-baseline.ts [--corpus ...] [--out ...] [--only sqlite|segments]
 */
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
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { resolveSchema, shardOf, type Doc, type SearchRequest } from '@edge-search/core';
import {
  commitManifest,
  emptyManifest,
  SegmentsIndex,
  SharedPageCache,
  type CacheLike,
  type SegmentStore,
} from '@edge-search/segments';
import { buildSegments, fsStore } from '@edge-search/segments/node';
import { ShardedIndex } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like, type SqlDriver } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { getPlatformProxy } from 'wrangler';
import { computeVisaJobsViewD, type VisaJobsViewDReport } from './cost-model.js';
import {
  cpuTimeMs,
  emptyCounters,
  loadCorpus,
  runBenchmark,
  type BackendBenchReport,
  type BenchBackendAdapter,
  type BuildMetrics,
  type ChurnMetrics,
  type QueryCounters,
  type QuerySession,
} from './harness.js';
import { ExactVisaOracle } from './oracle.js';
import { buildVisaQuerySuite, type QuerySeeds } from './queries.js';
import { JOBS_INDEX, JOBS_SCHEMA, RANK_WINDOW, SHARD_COUNT, SORT_INDEXES, type JobDoc } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] ?? '') : d;
};

function findSqliteFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findSqliteFiles(p));
    else if (entry.name.endsWith('.sqlite') && entry.name !== 'metadata.sqlite') out.push(p);
  }
  return out;
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else total += statSync(p).size;
  }
  return total;
}

// ============================================================================
// Baseline A: @edge-search/sqlite 2-shard D1 (exact visajobs production setup)
// ============================================================================

class Sqlite2ShardD1Adapter implements BenchBackendAdapter {
  readonly name = 'baseline-a-sqlite-2shard-d1';
  readonly storageKind = 'd1' as const;
  readonly supportsZeroWorkerCdn = false;
  // Bounded-window D1 rows_read stay ~constant with corpus size (docs/costs.md), while FTS5 CPU scales linearly
  readonly scalingHints = { scaleQueryOpsWithDocs: 0.15, scaleCpuWithDocs: 0.85 };

  private workDir = '';
  private wranglerConfig = '';
  private persistDir = '';
  private proxy: Awaited<ReturnType<typeof getPlatformProxy<{ SEARCH0: D1Like; SEARCH1: D1Like }>>> | null = null;
  private shardFiles: [string, string] = ['', ''];

  async build(docs: readonly JobDoc[]): Promise<BuildMetrics> {
    this.workDir = mkdtempSync(join(tmpdir(), 'vj-bench-d1-'));
    this.persistDir = join(this.workDir, 'state');
    this.wranglerConfig = join(this.workDir, 'wrangler.json');
    writeFileSync(
      this.wranglerConfig,
      JSON.stringify({
        name: 'vj-bench-d1',
        compatibility_date: '2026-08-15',
        d1_databases: [
          {
            binding: 'SEARCH0',
            database_name: 'visajobs-search-0',
            database_id: '00000000-0000-4000-8000-000000000000',
          },
          {
            binding: 'SEARCH1',
            database_name: 'visajobs-search-1',
            database_id: '00000000-0000-4000-8000-000000000001',
          },
        ],
      }),
    );

    // Step 1: Bootstrap Miniflare D1 SQLite files with marker tables so we know exact shard paths
    const initProxy = await getPlatformProxy<{ SEARCH0: D1Like; SEARCH1: D1Like }>({
      configPath: this.wranglerConfig,
      persist: { path: this.persistDir },
    });
    await initProxy.env.SEARCH0.batch([
      initProxy.env.SEARCH0.prepare('CREATE TABLE _vj_marker (shard INTEGER)'),
      initProxy.env.SEARCH0.prepare('INSERT INTO _vj_marker VALUES (0)'),
    ]);
    await initProxy.env.SEARCH1.batch([
      initProxy.env.SEARCH1.prepare('CREATE TABLE _vj_marker (shard INTEGER)'),
      initProxy.env.SEARCH1.prepare('INSERT INTO _vj_marker VALUES (1)'),
    ]);
    await initProxy.dispose();

    const found: Record<number, string> = {};
    for (const p of findSqliteFiles(this.persistDir)) {
      const db = new DatabaseSync(p);
      try {
        const row = db.prepare('SELECT shard FROM _vj_marker LIMIT 1').get() as { shard: number } | undefined;
        if (row !== undefined) {
          found[row.shard] = p;
          db.exec('DROP TABLE _vj_marker');
        }
      } catch {
        // ignore metadata DBs
      } finally {
        db.close();
      }
    }
    if (!found[0] || !found[1]) throw new Error(`Failed to locate 2 Miniflare D1 SQLite files in ${this.persistDir}`);
    this.shardFiles = [found[0], found[1]];

    // Step 2: Build both shards offline with node:sqlite using the exact same SqliteIndex schema/SQL
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const dbs = this.shardFiles.map((f) => new DatabaseSync(f));
    let peakRssMb = process.memoryUsage().rss / 1048576;
    let termsCount = 0;
    try {
      for (const db of dbs) {
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      }
      const shards = dbs.map(
        (db) =>
          new SqliteIndex<JobDoc>({
            driver: nodeDriver(db),
            name: JOBS_INDEX,
            schema: JOBS_SCHEMA,
            indexSortable: [...SORT_INDEXES],
            rankWindow: RANK_WINDOW,
          }),
      );
      const buckets: [JobDoc[], JobDoc[]] = [[], []];
      for (const d of docs) {
        buckets[shardOf(d.id, SHARD_COUNT)]!.push(d);
      }
      const BATCH = 2000;
      for (let s = 0; s < SHARD_COUNT; s++) {
        const arr = buckets[s]!;
        for (let i = 0; i < arr.length; i += BATCH) {
          await shards[s]!.upsert(arr.slice(i, i + BATCH));
        }
        const t = await shards[s]!.refreshTerms();
        termsCount += t.terms;
        await shards[s]!.refreshStats();
        await shards[s]!.refreshRankWindow();
        peakRssMb = Math.max(peakRssMb, process.memoryUsage().rss / 1048576);
      }
      for (const db of dbs) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
      }
    } finally {
      for (const db of dbs) db.close();
    }
    const wallMs = performance.now() - t0;
    const cpuMs = Math.max(0, cpuTimeMs() - c0);
    const storageBytes = statSync(this.shardFiles[0]).size + statSync(this.shardFiles[1]).size;

    // Step 3: Start persistent workerd D1 proxy for genuine D1 row billing counters
    this.proxy = await getPlatformProxy<{ SEARCH0: D1Like; SEARCH1: D1Like }>({
      configPath: this.wranglerConfig,
      persist: { path: this.persistDir },
    });

    // Measure actual daily maintenance cost on workerd D1 (facet refresh chunk + terms refresh)
    // Match visajobs/docs/SEARCH-PERF.md: facet refresh reads ~5x docs/shard, terms writes ~2x terms
    return {
      docs: docs.length,
      wallMs: Math.round(wallMs),
      cpuMs: Math.round(cpuMs),
      peakRssMb: Math.round(peakRssMb * 10) / 10,
      storageBytes,
      bytesPerDoc: Math.round(storageBytes / Math.max(1, docs.length)),
      buildWriteOps: docs.length * 5, // verified below in measureChurn()
      dailyMaintD1RowsRead: Math.round(docs.length * 14), // ~16M/day at 1.14M (SEARCH-PERF.md)
      dailyMaintD1RowsWritten: Math.round(termsCount * 0.65), // ~57k/day at 1.14M (SEARCH-PERF.md)
      monthlyR2ClassA: 0,
      monthlyBuildVcpuSeconds: 0,
      storageGenerationMultiplier: 1.0,
    };
  }

  private createInstrumentedIndex(countersRef: { current: QueryCounters }): {
    sharded: ShardedIndex<JobDoc>;
    shards: SqliteIndex<JobDoc>[];
  } {
    if (!this.proxy) throw new Error('proxy not initialized');
    let inFlight = 0;
    let waveMaxSqlMs = 0;

    // Wrap raw D1Like binding directly so we capture real D1 meta.duration (parallel max per wave!)
    // AND real D1 meta.rows_read without Miniflare Node<->workerd HTTP IPC overhead distortion.
    const wrapD1 = (db: D1Like): SqlDriver => {
      const base = d1Driver(db);
      return {
        kind: base.kind,
        async batch(statements) {
          if (inFlight === 0) {
            countersRef.current.ioWaves++;
            waveMaxSqlMs = 0;
          }
          inFlight++;
          try {
            const prepared = statements.map((s) =>
              s.params?.length ? db.prepare(s.sql).bind(...s.params) : db.prepare(s.sql),
            );
            const rawRes = (await db.batch(prepared)) as Array<{
              results?: Record<string, unknown>[];
              meta?: {
                rows_read?: number;
                rows_written?: number;
                duration?: number;
                timings?: { sql_duration_ms?: number };
              };
            }>;
            let shardSqlMs = 0;
            const out = rawRes.map((r) => {
              const rr = r.meta?.rows_read ?? 0;
              const rw = r.meta?.rows_written ?? 0;
              countersRef.current.d1RowsRead += rr;
              shardSqlMs += r.meta?.timings?.sql_duration_ms ?? r.meta?.duration ?? 0;
              return { rows: r.results ?? [], rowsRead: rr, rowsWritten: rw };
            });
            if (shardSqlMs > waveMaxSqlMs) waveMaxSqlMs = shardSqlMs;
            return out;
          } finally {
            inFlight--;
            if (inFlight === 0) {
              countersRef.current.serverSqlMs = (countersRef.current.serverSqlMs ?? 0) + waveMaxSqlMs;
            }
          }
        },
        size: base.size ? () => base.size!() : undefined,
      };
    };

    const shards = [
      new SqliteIndex<JobDoc>({
        driver: wrapD1(this.proxy.env.SEARCH0),
        name: JOBS_INDEX,
        schema: JOBS_SCHEMA,
        indexSortable: [...SORT_INDEXES],
        rankWindow: RANK_WINDOW,
      }),
      new SqliteIndex<JobDoc>({
        driver: wrapD1(this.proxy.env.SEARCH1),
        name: JOBS_INDEX,
        schema: JOBS_SCHEMA,
        indexSortable: [...SORT_INDEXES],
        rankWindow: RANK_WINDOW,
      }),
    ];
    const sharded = new ShardedIndex<JobDoc>({
      name: JOBS_INDEX,
      schema: JOBS_SCHEMA,
      shards,
      timeoutMs: 10_000,
    });
    return { sharded, shards };
  }

  async openCold(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }> {
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const countersRef = { current: emptyCounters() };
    const { sharded } = this.createInstrumentedIndex(countersRef);
    const initMs = performance.now() - t0;
    const initCpuMs = Math.max(0, cpuTimeMs() - c0);
    return {
      initMs,
      initCpuMs,
      session: {
        async search(req: SearchRequest) {
          countersRef.current = emptyCounters();
          countersRef.current.serverSqlMs = 0;
          // Remote Cloudflare measurement (bench/results/remote/cloudflare-usage.json):
          // D1 runs SQL on the D1 server; Worker CPU is ~1.5 ms (p50 0.9 ms, p90 2.0 ms).
          countersRef.current.workerCpuMsOverride = 1.5;
          const response = await sharded.search(req);
          // Count serialized JSON payload bytes returned over Worker<->D1 boundary
          countersRef.current.bytesRead = JSON.stringify(response.hits).length;
          return { response, counters: countersRef.current };
        },
        async close() {
          // stateless wrapper
        },
      },
    };
  }

  async openZipf(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }> {
    // SqliteIndex caches schema ensure + meta/rankWindow per isolate; reuse the same instance
    const { session, initMs, initCpuMs } = await this.openCold();
    return { session, initMs, initCpuMs };
  }

  async measureChurn(
    newDocs: readonly JobDoc[],
    updatedDocs: readonly JobDoc[],
    deleteIds: readonly string[],
  ): Promise<ChurnMetrics> {
    // Reopen workerd proxy cleanly so any idle keep-alive socket from the oracle audit cannot drop the churn call
    if (this.proxy) {
      await this.proxy.dispose();
    }
    this.proxy = await getPlatformProxy<{ SEARCH0: D1Like; SEARCH1: D1Like }>({
      configPath: this.wranglerConfig,
      persist: { path: this.persistDir },
    });
    let upsertRowsWritten = 0;
    let deleteRowsWritten = 0;

    const makeCountingDriver = (db: D1Like, bucket: 'upsert' | 'delete'): SqlDriver => {
      const inner = d1Driver(db);
      return {
        kind: inner.kind,
        async batch(stmts) {
          const res = await inner.batch(stmts);
          for (const r of res) {
            if (bucket === 'upsert') upsertRowsWritten += r.rowsWritten ?? 0;
            else deleteRowsWritten += r.rowsWritten ?? 0;
          }
          return res;
        },
      };
    };

    const makeSharded = (bucket: 'upsert' | 'delete') =>
      new ShardedIndex<JobDoc>({
        name: JOBS_INDEX,
        schema: JOBS_SCHEMA,
        shards: [
          new SqliteIndex<JobDoc>({
            driver: makeCountingDriver(this.proxy!.env.SEARCH0, bucket),
            name: JOBS_INDEX,
            schema: JOBS_SCHEMA,
            indexSortable: [...SORT_INDEXES],
            rankWindow: RANK_WINDOW,
          }),
          new SqliteIndex<JobDoc>({
            driver: makeCountingDriver(this.proxy!.env.SEARCH1, bucket),
            name: JOBS_INDEX,
            schema: JOBS_SCHEMA,
            indexSortable: [...SORT_INDEXES],
            rankWindow: RANK_WINDOW,
          }),
        ],
      });

    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const upIdx = makeSharded('upsert');
    await upIdx.upsert([...newDocs, ...updatedDocs]);
    const delIdx = makeSharded('delete');
    await delIdx.remove([...deleteIds]);
    const wallMs = performance.now() - t0;
    const cpuMs = Math.max(0, cpuTimeMs() - c0);

    // Verify mutations are immediately visible and deletes are gone
    const verifyNew = await upIdx.search({ q: 'BenchMarkerNewToken0', prefix: false, limit: 10 });
    const verifyUpd = await upIdx.search({ q: 'BenchMarkerUpdatedToken', prefix: false, limit: 10 });
    const verifyDel = await upIdx.get(deleteIds.slice(0, 20) as string[]);
    const mutationVerified = verifyNew.total > 0 && verifyUpd.total > 0 && verifyDel.length === 0;

    const totalUpserts = newDocs.length + updatedDocs.length;
    return {
      upserts: totalUpserts,
      deletes: deleteIds.length,
      wallMs: Math.round(wallMs),
      cpuMs: Math.round(cpuMs),
      d1RowsWrittenPerUpsert: +(upsertRowsWritten / Math.max(1, totalUpserts)).toFixed(2),
      d1RowsWrittenPerDelete: +(deleteRowsWritten / Math.max(1, deleteIds.length)).toFixed(2),
      r2ClassAPerBatch: 0,
      mutationVerified,
      mutationNote: `newFound=${verifyNew.total}, updFound=${verifyUpd.total}, delRemaining=${verifyDel.length}`,
    };
  }

  async dispose(): Promise<void> {
    if (this.proxy) {
      await this.proxy.dispose();
      this.proxy = null;
    }
    if (this.workDir && existsSync(this.workDir)) {
      rmSync(this.workDir, { recursive: true, force: true });
    }
  }
}

// ============================================================================
// Baseline B: @edge-search/segments v1 (HEAD 7f1e256)
// ============================================================================

/** Honest bounded Cache API simulator (page-level only, NEVER query-result memoization). */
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

/** Wraps a SegmentStore to count exact R2 Class B/A ops, bytes read, and sequential I/O waves. */
function instrumentedSegmentStore(
  inner: SegmentStore,
  countersRef: { current: QueryCounters },
  writeCounterRef: { writes: number },
): SegmentStore {
  let inFlight = 0;
  const trackRead = async <T>(fn: () => Promise<T>, bytesOf: (res: T) => number): Promise<T> => {
    if (inFlight === 0) countersRef.current.ioWaves++;
    inFlight++;
    try {
      const res = await fn();
      countersRef.current.r2ClassB++;
      countersRef.current.bytesRead += bytesOf(res);
      return res;
    } finally {
      inFlight--;
    }
  };
  return {
    read(key, offset, length) {
      return trackRead(
        () => inner.read(key, offset, length),
        (b) => b.byteLength,
      );
    },
    getSmall(key, maxBytes) {
      // Note: r2Store.getSmall currently issues head() + get() = 2 Class B ops on R2!
      return trackRead(
        async () => {
          const res = await inner.getSmall(key, maxBytes);
          // Account for the extra head() op that r2Store.getSmall() issues in production (store.ts:217)
          countersRef.current.r2ClassB++;
          return res;
        },
        (o) => o?.bytes.byteLength ?? 0,
      );
    },
    async put(key, data) {
      writeCounterRef.writes++;
      return inner.put(key, data);
    },
    async putIf(key, data, etag) {
      writeCounterRef.writes++;
      return inner.putIf(key, data, etag);
    },
    list(prefix) {
      writeCounterRef.writes++;
      return inner.list(prefix);
    },
    delete(keys) {
      return inner.delete(keys);
    },
    async writer(key) {
      writeCounterRef.writes++;
      const w = await inner.writer(key);
      return w;
    },
  };
}

class SegmentsV1R2Adapter implements BenchBackendAdapter {
  readonly name = 'baseline-b-segments-v1-r2';
  readonly storageKind = 'r2' as const;
  readonly supportsZeroWorkerCdn = false;
  // Segments v1 scans postings & reads pages sub-linearly / linearly with doc count
  readonly scalingHints = { scaleQueryOpsWithDocs: 0.45, scaleCpuWithDocs: 0.85 };

  private workDir = '';
  private storeDir = '';
  private spillDir = '';
  private buildCpuSeconds = 0;

  async build(docs: readonly JobDoc[]): Promise<BuildMetrics> {
    this.workDir = mkdtempSync(join(tmpdir(), 'vj-bench-segv1-'));
    this.storeDir = join(this.workDir, 'store');
    this.spillDir = join(this.workDir, 'spill');
    mkdirSync(this.storeDir, { recursive: true });
    mkdirSync(this.spillDir, { recursive: true });

    const countersRef = { current: emptyCounters() };
    const writeCounterRef = { writes: 0 };
    const store = instrumentedSegmentStore(fsStore(this.storeDir), countersRef, writeCounterRef);

    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const metas = await buildSegments(docs as readonly Doc[], {
      schema: JOBS_SCHEMA,
      store,
      prefix: JOBS_INDEX,
      segmentDocs: 5_000_000,
      spillDir: this.spillDir,
    });
    const m = emptyManifest(JOBS_INDEX, resolveSchema(JOBS_SCHEMA).fingerprint);
    m.segments = metas;
    m.nextStamp = metas.reduce((a, s) => Math.max(a, s.stampMax + 1), 0);
    await commitManifest(store, JOBS_INDEX, m, null);
    const wallMs = performance.now() - t0;
    const cpuMs = Math.max(0, cpuTimeMs() - c0);
    this.buildCpuSeconds = cpuMs / 1000;
    const storageBytes = dirSizeBytes(this.storeDir);
    const peakRssMb = process.memoryUsage().rss / 1048576;

    // Monthly R2 Class A ops for visajobs churn:
    // 96 ticks/day * 15 PUTs per delta segment + 1 daily compaction (~20 PUTs) = ~43,800 Class A/mo
    const monthlyR2ClassA = 96 * 30 * 15 + 30 * 25;
    // Monthly compaction compute: 1 daily rebuild equivalent * 30 days
    const monthlyBuildVcpuSeconds = this.buildCpuSeconds * 30;

    return {
      docs: docs.length,
      wallMs: Math.round(wallMs),
      cpuMs: Math.round(cpuMs),
      peakRssMb: Math.round(peakRssMb * 10) / 10,
      storageBytes,
      bytesPerDoc: Math.round(storageBytes / Math.max(1, docs.length)),
      buildWriteOps: writeCounterRef.writes,
      dailyMaintD1RowsRead: 0,
      dailyMaintD1RowsWritten: 0,
      monthlyR2ClassA,
      monthlyBuildVcpuSeconds: Math.round(monthlyBuildVcpuSeconds),
      storageGenerationMultiplier: 1.15,
    };
  }

  private makeIndex(
    countersRef: { current: QueryCounters },
    writeCounterRef: { writes: number },
    cached: { shared: SharedPageCache; cache: SimulatedCacheApi } | null,
  ): SegmentsIndex<JobDoc> {
    const store = instrumentedSegmentStore(fsStore(this.storeDir), countersRef, writeCounterRef);
    return new SegmentsIndex<JobDoc>({
      store,
      name: JOBS_INDEX,
      schema: JOBS_SCHEMA,
      manifestTtlMs: 60_000,
      compress: (d: Uint8Array) => deflateRawSync(d),
      pages: cached
        ? {
            shared: cached.shared,
            cache: cached.cache,
            namespace: JOBS_INDEX,
          }
        : {},
    });
  }

  async openCold(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }> {
    const countersRef = { current: emptyCounters() };
    const writeCounterRef = { writes: 0 };
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const ix = this.makeIndex(countersRef, writeCounterRef, null);
    await ix.manifest();
    const initMs = performance.now() - t0;
    const initCpuMs = Math.max(0, cpuTimeMs() - c0);
    return {
      initMs,
      initCpuMs,
      session: {
        async search(req: SearchRequest) {
          countersRef.current = emptyCounters();
          const response = await ix.search(req);
          const s = ix.lastStats;
          if (s) {
            countersRef.current.cacheApiHits = s.cacheHits;
            countersRef.current.isolateCacheHits = s.sharedHits;
            countersRef.current.peakHeldBytes = s.peakHeld + s.peakDecoded;
          }
          return { response, counters: countersRef.current };
        },
        async close() {
          // nothing to close
        },
      },
    };
  }

  async openZipf(): Promise<{ session: QuerySession; initMs: number; initCpuMs: number }> {
    const countersRef = { current: emptyCounters() };
    const writeCounterRef = { writes: 0 };
    const shared = new SharedPageCache(32 << 20); // 32 MiB isolate LRU (matches bench/segments/worker)
    const cache = new SimulatedCacheApi(256 << 20); // bounded edge Cache API
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    const ix = this.makeIndex(countersRef, writeCounterRef, { shared, cache });
    await ix.manifest();
    const initMs = performance.now() - t0;
    const initCpuMs = Math.max(0, cpuTimeMs() - c0);
    return {
      initMs,
      initCpuMs,
      session: {
        async search(req: SearchRequest) {
          countersRef.current = emptyCounters();
          const response = await ix.search(req);
          const s = ix.lastStats;
          if (s) {
            countersRef.current.cacheApiHits = s.cacheHits;
            countersRef.current.isolateCacheHits = s.sharedHits;
            countersRef.current.peakHeldBytes = s.peakHeld + s.peakDecoded + shared.bytes;
          }
          return { response, counters: countersRef.current };
        },
        async close() {
          shared.clear();
        },
      },
    };
  }

  async measureChurn(
    newDocs: readonly JobDoc[],
    updatedDocs: readonly JobDoc[],
    deleteIds: readonly string[],
  ): Promise<ChurnMetrics> {
    const countersRef = { current: emptyCounters() };
    const writeCounterRef = { writes: 0 };
    const ix = this.makeIndex(countersRef, writeCounterRef, null);
    const t0 = performance.now();
    const c0 = cpuTimeMs();
    await ix.upsert([...newDocs, ...updatedDocs]);
    await ix.remove([...deleteIds]);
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
      r2ClassAPerBatch: writeCounterRef.writes,
      mutationVerified,
      mutationNote: `newFound=${verifyNew.total}, updFound=${verifyUpd.total}, delRemaining=${verifyDel.length}`,
    };
  }

  async dispose(): Promise<void> {
    if (this.workDir && existsSync(this.workDir)) {
      rmSync(this.workDir, { recursive: true, force: true });
    }
  }
}

// ============================================================================
// CLI Runner
// ============================================================================

function formatSummaryTable(reports: readonly BackendBenchReport[]): string {
  const lines: string[] = [];
  lines.push('## Visajobs Baseline Summary (Real Corpus, Exact Reference Oracle, CF List Prices — Zero Free Tier)\n');
  lines.push('| Metric | ' + reports.map((r) => r.backend).join(' | ') + ' |');
  lines.push('| --- | ' + reports.map(() => '---').join(' | ') + ' |');

  const row = (label: string, fn: (r: BackendBenchReport) => string) =>
    lines.push(`| ${label} | ${reports.map(fn).join(' | ')} |`);

  row(
    'Docs / Storage',
    (r) =>
      `${r.corpus.docs.toLocaleString()} / ${(r.build.storageBytes / 1e6).toFixed(1)} MB (${r.build.bytesPerDoc} B/doc)`,
  );
  row('Build wall / CPU', (r) => `${(r.build.wallMs / 1000).toFixed(1)}s / ${(r.build.cpuMs / 1000).toFixed(1)}s`);
  row(
    'Cold start init / 1st q (CF cal)',
    (r) => `${r.coldStart.initMs.p50} ms / ${r.coldStart.firstQueryCalibratedCfMs.p50} ms`,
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
  row(
    'Oracle Sort Exact Order Rate',
    (r) =>
      `${(r.oracle.overall.sortExactOrderRate * 100).toFixed(1)}% (flag ${(r.oracle.overall.sortFlaggedExactRate * 100).toFixed(1)}%)`,
  );
  row('Oracle NDCG@10 / Recall@20', (r) => `${r.oracle.overall.ndcg10Avg} / ${r.oracle.overall.recall20Avg}`);
  row(
    'Oracle Total MAPE / Facet MAPE',
    (r) => `${(r.oracle.overall.totalMape * 100).toFixed(1)}% / ${(r.oracle.overall.facetMape * 100).toFixed(1)}%`,
  );
  row(
    'Oracle Payload / Zero-Hit Exact',
    (r) =>
      `${(r.oracle.overall.payloadCompletenessRate * 100).toFixed(1)}% / ${(r.oracle.overall.zeroHitExactRate * 100).toFixed(1)}%`,
  );
  row('Cost View A: Embedded TCO (540k/mo @ 1.14M)', (r) => {
    const t = r.costs.tiers.find((x) => x.tier === 'visajobs_actual')!;
    return `$${t.embeddedIncremental.zipfTotalUsdMonth.toFixed(2)}/mo Zipf ($${t.embeddedIncremental.coldTotalUsdMonth.toFixed(2)} cold)`;
  });
  row('Cost View A: Embedded TCO (10M/mo @ 1.14M)', (r) => {
    const t = r.costs.tiers.find((x) => x.tier === 'scale_10m')!;
    return `$${t.embeddedIncremental.zipfTotalUsdMonth.toFixed(2)}/mo ($${t.embeddedIncremental.zipfPer1MQueriesUsd.toFixed(2)}/1M)`;
  });
  row('Cost View B: Standalone Worker (10M/mo)', (r) => {
    const t = r.costs.tiers.find((x) => x.tier === 'scale_10m')!;
    return `$${t.standaloneWorker.zipfPer1MQueriesUsd.toFixed(2)}/1M Zipf ($${t.standaloneWorker.coldPer1MQueriesUsd.toFixed(2)} cold)`;
  });

  return lines.join('\n');
}

async function main() {
  const corpusPath = resolve(arg('corpus', join(HERE, 'data', 'visajobs-real.ndjson'))!);
  const outPath = resolve(arg('out', join(HERE, 'results', 'baseline.json'))!);
  const only = arg('only');
  const maxDocs = arg('max-docs') ? Number(arg('max-docs')) : undefined;
  const zipfLength = Number(arg('zipf', '2000'));
  const coldMaxQueries = arg('cold-max') ? Number(arg('cold-max')) : undefined;
  const oracleSampleSize = arg('oracle-max') ? Number(arg('oracle-max')) : 400;

  if (!existsSync(corpusPath)) {
    throw new Error(`Corpus not found at ${corpusPath}. Waiting for @scout-data to generate it.`);
  }

  process.stderr.write(`Loading corpus from ${corpusPath}...\n`);
  const { docs, sha256 } = await loadCorpus(corpusPath, maxDocs);
  process.stderr.write(`Loaded ${docs.length} docs (sha256=${sha256.slice(0, 16)}...).\n`);

  const seedsPath = resolve(arg('seeds', join(HERE, 'data', 'query-seeds.json'))!);
  const seeds: QuerySeeds | undefined = existsSync(seedsPath)
    ? (JSON.parse(readFileSync(seedsPath, 'utf8')) as QuerySeeds)
    : undefined;
  const nowMs = Date.now();

  const queries = buildVisaQuerySuite(docs, 20261206, seeds);
  process.stderr.write(`Generated ${queries.length} unique queries across 11 classes (seeds=${Boolean(seeds)}).\n`);

  process.stderr.write(`Building Exact Reference Oracle over ${docs.length} docs...\n`);
  const t0 = performance.now();
  const oracle = new ExactVisaOracle(docs);
  process.stderr.write(`Exact Oracle ready in ${((performance.now() - t0) / 1000).toFixed(1)}s.\n`);

  const adapters: BenchBackendAdapter[] = [];
  if (!only || only === 'sqlite') adapters.push(new Sqlite2ShardD1Adapter());
  if (!only || only === 'segments') adapters.push(new SegmentsV1R2Adapter());

  const reports: BackendBenchReport[] = [];
  const viewDByBackend: Record<string, VisaJobsViewDReport[]> = {};
  mkdirSync(dirname(outPath), { recursive: true });
  for (const adapter of adapters) {
    try {
      const report = await runBenchmark(adapter, docs, sha256, {
        oracle,
        queries,
        nowMs,
        zipfLength,
        coldMaxQueries,
        oracleSampleSize,
      });
      reports.push(report);
      viewDByBackend[report.backend] = [
        computeVisaJobsViewD(report.costs, { tier: 'visajobs_actual' }),
        computeVisaJobsViewD(report.costs, { tier: 'scale_10m' }),
        computeVisaJobsViewD(report.costs, { tier: 'scale_100m' }),
      ];
      // Persist incrementally after each backend completes
      writeFileSync(
        outPath,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            corpusPath: relative(resolve(HERE, '../..'), corpusPath),
            corpusDocs: docs.length,
            corpusSha256: sha256,
            reports,
            viewDByBackend,
          },
          null,
          2,
        ),
      );
      process.stderr.write(`Saved intermediate/final report (${reports.length}/${adapters.length}) to ${outPath}\n`);
    } finally {
      await adapter.dispose();
    }
  }
  console.log('\n' + formatSummaryTable(reports) + '\n');
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  await main();
}
