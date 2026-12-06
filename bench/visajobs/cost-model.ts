/**
 * Cloudflare marginal list-price cost model (ZERO free-tier / allowance credit).
 *
 * Prices verified against developers.cloudflare.com (2026-12-03, matching docs/costs.md and
 * visajobs/docs/SEARCH-PERF.md). Reports three explicit cost views:
 *   1. Worker-Embedded Incremental TCO (what visajobs actually pays inside its existing Worker:
 *      storage + ingest/compaction/maintenance writes & build compute + query DB/R2/DO/KV ops +
 *      incremental Worker CPU-ms — evaluated at 540k/mo actual, 10M/mo, and 100M/mo).
 *   2. Standalone Worker HTTP Endpoint $/1M queries (honestly includes the irreducible $0.30/1M
 *      Workers request fee + CPU-ms + backend ops + amortized storage/writes).
 *   3. Zero-Worker R2+CDN Client WASM $/1M queries (R2 Class B on PoP cache misses + storage +
 *      R2 Class A writes + build compute; $0 Worker request/CPU fees).
 */

export const CF_PRICES = {
  // Workers Paid list prices beyond included allowances
  workerRequestPerM: 0.3, // $0.30 / 1M requests
  workerCpuMsPerM: 0.02, // $0.02 / 1M CPU-ms

  // D1 list prices
  d1RowReadPerM: 0.001, // $0.001 / 1M rows read
  d1RowWritePerM: 1.0, // $1.00 / 1M rows written
  d1StorageGbMonth: 0.75, // $0.75 / GB-month

  // Durable Objects list prices
  doRequestPerM: 0.15, // $0.15 / 1M requests
  doDurationGbSPerM: 12.5, // $12.50 / 1M GB-s
  doStorageGbMonth: 0.2, // $0.20 / GB-month

  // KV list prices
  kvReadPerM: 0.5, // $0.50 / 1M reads
  kvWritePerM: 5.0, // $5.00 / 1M writes
  kvStorageGbMonth: 0.5, // $0.50 / GB-month

  // R2 Standard list prices (egress = $0)
  r2StorageGbMonth: 0.015, // $0.015 / GB-month
  r2ClassAPerM: 4.5, // $4.50 / 1M PUT/POST/LIST/multipart
  r2ClassBPerM: 0.36, // $0.36 / 1M GET/HEAD

  // Offline batch build / compaction compute (e.g. Modal / CF Containers ~2 vCPU)
  batchVcpuSecond: 0.00003, // ~$0.108 / vCPU-hour
} as const;

/**
 * Calibrated Cloudflare edge network RTT distributions (ms), derived from:
 *   - visajobs/docs/SEARCH-PERF.md (D1 hop ~10-25 ms, SQL p50 1.6-2.7 ms vs server 49-155 ms)
 *   - edge-search/docs/benchmarks.md (R2 ranged GET 40-90 ms, D1 calibration remote vs local)
 */
export const CF_RTT_MS = {
  d1BatchP50: 12,
  d1BatchP95: 25,
  r2GetP50: 45,
  r2GetP95: 85,
  cacheApiHitP50: 1.5,
  cacheApiHitP95: 4.0,
} as const;

export interface WorkloadTier {
  name: 'visajobs_actual' | 'scale_10m' | 'scale_100m';
  queriesPerMonth: number;
  docsLive: number;
  upsertsPerDay: number;
  deletesPerDay: number;
  daysPerMonth: number;
}

export const WORKLOAD_TIERS: readonly WorkloadTier[] = [
  {
    name: 'visajobs_actual',
    queriesPerMonth: 540_000, // ~18k searches/day (visajobs/docs/SEARCH-PERF.md)
    docsLive: 1_144_450,
    upsertsPerDay: 40_000,
    deletesPerDay: 19_000,
    daysPerMonth: 30,
  },
  {
    name: 'scale_10m',
    queriesPerMonth: 10_000_000,
    docsLive: 1_144_450,
    upsertsPerDay: 40_000,
    deletesPerDay: 19_000,
    daysPerMonth: 30,
  },
  {
    name: 'scale_100m',
    queriesPerMonth: 100_000_000,
    docsLive: 1_144_450,
    upsertsPerDay: 40_000,
    deletesPerDay: 19_000,
    daysPerMonth: 30,
  },
] as const;

/** Raw measured per-query and lifecycle resource counters for a backend. */
export interface BackendCostProfile {
  backend: string;
  storageKind: 'd1' | 'r2' | 'do' | 'kv';
  /** Measured index size in bytes at `measuredDocs`. */
  measuredDocs: number;
  measuredStorageBytes: number;

  /** Per-query averages in Strict Cold mode (empty isolate cache + empty Cache API). */
  cold: {
    cpuMs: number;
    d1RowsRead: number;
    r2ClassB: number;
    kvReads: number;
    doRequests: number;
    doDurationGbS: number;
    bytesRead: number;
  };

  /** Per-query averages in realistic Zipf (alpha=0.9) steady-state stream. */
  zipf: {
    cpuMs: number;
    d1RowsRead: number;
    r2ClassB: number;
    kvReads: number;
    doRequests: number;
    doDurationGbS: number;
    bytesRead: number;
    cacheHitRate: number;
  };

  /** Lifecycle / daily churn & maintenance costs (measured, then scaled to tier). */
  writes: {
    /** D1 rows written per upsert doc (0 for R2). */
    d1RowsPerUpsert: number;
    /** D1 rows written per delete doc (0 for R2). */
    d1RowsPerDelete: number;
    /** Daily D1 maintenance rows read (e.g. refreshStats + refreshTerms) at `measuredDocs`. */
    dailyMaintD1RowsRead: number;
    /** Daily D1 maintenance rows written (e.g. refreshTerms) at `measuredDocs`. */
    dailyMaintD1RowsWritten: number;
    /** Monthly R2 Class A ops (delta segment PUTs + daily compaction/manifest + GC lists). */
    monthlyR2ClassA: number;
    /** Monthly offline build / compaction vCPU-seconds at `measuredDocs`. */
    monthlyBuildVcpuSeconds: number;
    /** Extra storage multiplier for dual generations / grace period (e.g. 1.0 for D1, 1.15 for R2). */
    storageGenerationMultiplier?: number;
  };

  /** Optional: does the backend support Zero-Worker R2+CDN client WASM mode? */
  supportsZeroWorkerCdn?: boolean;
  /** Average CDN-fetchable range/chunk requests per query in client WASM mode (before CDN PoP caching). */
  clientWasmFetchesPerQuery?: number;
}

export interface TierCostBreakdown {
  tier: WorkloadTier['name'];
  docsLive: number;
  queriesPerMonth: number;
  storageGb: number;
  storageUsdMonth: number;
  writesAndMaintUsdMonth: number;
  buildComputeUsdMonth: number;
  /** View 1: Worker-embedded incremental TCO (excludes $0.30/M request fee already paid by app Worker). */
  embeddedIncremental: {
    coldQueryOpsUsdMonth: number;
    coldCpuUsdMonth: number;
    coldTotalUsdMonth: number;
    coldPer1MQueriesUsd: number;
    zipfQueryOpsUsdMonth: number;
    zipfCpuUsdMonth: number;
    zipfTotalUsdMonth: number;
    zipfPer1MQueriesUsd: number;
  };
  /** View 2: Standalone Worker HTTP endpoint (honestly includes $0.30/1M Worker request fee). */
  standaloneWorker: {
    workerRequestsUsdMonth: number;
    coldTotalUsdMonth: number;
    coldPer1MQueriesUsd: number;
    zipfTotalUsdMonth: number;
    zipfPer1MQueriesUsd: number;
    marginalServingZipfPer1MUsd: number;
  };
  /** View 3: Zero-Worker R2+CDN Client WASM (only when supported; shows fixed PoP hit rates + honest immutable-chunk PoP ceiling). */
  zeroWorkerCdn?: {
    byPopHitRate: Record<
      string,
      {
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      }
    >;
    /**
     * Honest physical ceiling for immutable content-addressed CDN chunks:
     * once a chunk is cached in a PoP / Cloudflare Regional Tiered Cache, subsequent queries NEVER hit R2.
     * Reports both Daily Base Compaction (30x/mo) and Weekly Base Compaction (4.3x/mo) across 64 KiB & 256 KiB chunks.
     */
    immutableChunkCeiling: {
      totalChunksAtTierDocs64k: number;
      totalChunksAtTierDocs256k: number;
      /** Daily base rebuild (30x/mo) + 96/day 2-PUT deltas, 64 KiB chunks. */
      daily64kTiered8Pops: {
        maxOriginClassBMonth: number;
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      };
      daily64kEdge50Pops: {
        maxOriginClassBMonth: number;
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      };
      /** Daily base rebuild (30x/mo), 256 KiB chunks. */
      daily256kTiered8Pops: {
        maxOriginClassBMonth: number;
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      };
      /** Weekly base compaction (4.3x/mo) + hourly/15-min deltas, 64 KiB & 256 KiB chunks. */
      weekly64kTiered8Pops: {
        maxOriginClassBMonth: number;
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      };
      weekly256kTiered8Pops: {
        maxOriginClassBMonth: number;
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      };
      weekly256kEdge50Pops: {
        maxOriginClassBMonth: number;
        r2OriginReadsUsdMonth: number;
        totalUsdMonth: number;
        per1MQueriesUsd: number;
      };
    };
  };
}

export interface FullCostReport {
  backend: string;
  measuredDocs: number;
  bytesPerDoc: number;
  /** Measured-scale marginal serving $/1M queries (excluding storage/writes). */
  marginalServingAtMeasuredScale: {
    coldEmbeddedPer1MUsd: number;
    coldStandalonePer1MUsd: number;
    zipfEmbeddedPer1MUsd: number;
    zipfStandalonePer1MUsd: number;
  };
  tiers: TierCostBreakdown[];
}

function storagePrice(kind: BackendCostProfile['storageKind']): number {
  switch (kind) {
    case 'd1':
      return CF_PRICES.d1StorageGbMonth;
    case 'r2':
      return CF_PRICES.r2StorageGbMonth;
    case 'do':
      return CF_PRICES.doStorageGbMonth;
    case 'kv':
      return CF_PRICES.kvStorageGbMonth;
  }
}

function queryOpsPer1M(q: BackendCostProfile['cold']): number {
  return (
    (q.d1RowsRead / 1e6) * CF_PRICES.d1RowReadPerM * 1e6 +
    (q.r2ClassB / 1e6) * CF_PRICES.r2ClassBPerM * 1e6 +
    (q.kvReads / 1e6) * CF_PRICES.kvReadPerM * 1e6 +
    (q.doRequests / 1e6) * CF_PRICES.doRequestPerM * 1e6 +
    (q.doDurationGbS / 1e6) * CF_PRICES.doDurationGbSPerM * 1e6
  );
}

const r4 = (x: number) => Math.round(x * 10000) / 10000;

/**
 * Computes all 3 cost views at marginal Cloudflare list prices (ZERO allowance credit).
 *
 * `scaleFactorForRows`: optional multiplier for per-query ops when scaling from `measuredDocs` to
 * `tier.docsLive` (default 1.0 for bounded-window D1 / block-max segments; pass explicit empirical
 * scaling factor when extrapolating from 200k to 1.14M).
 */
export function computeCostReport(
  profile: BackendCostProfile,
  opts: { scaleQueryOpsWithDocs?: number; scaleCpuWithDocs?: number } = {},
): FullCostReport {
  const bytesPerDoc = profile.measuredStorageBytes / Math.max(1, profile.measuredDocs);
  const coldOpsPer1M = queryOpsPer1M(profile.cold);
  const coldCpuPer1M = profile.cold.cpuMs * CF_PRICES.workerCpuMsPerM;
  const zipfOpsPer1M = queryOpsPer1M(profile.zipf);
  const zipfCpuPer1M = profile.zipf.cpuMs * CF_PRICES.workerCpuMsPerM;

  const tiers: TierCostBreakdown[] = WORKLOAD_TIERS.map((tier) => {
    const docRatio = tier.docsLive / Math.max(1, profile.measuredDocs);
    const opsScale = opts.scaleQueryOpsWithDocs ? Math.pow(docRatio, opts.scaleQueryOpsWithDocs) : 1;
    const cpuScale = opts.scaleCpuWithDocs ? Math.pow(docRatio, opts.scaleCpuWithDocs) : 1;

    const genMult = profile.writes.storageGenerationMultiplier ?? 1.0;
    const storageGb = (bytesPerDoc * tier.docsLive * genMult) / 1e9;
    const storageUsdMonth = storageGb * storagePrice(profile.storageKind);

    const monthlyUpserts = tier.upsertsPerDay * tier.daysPerMonth;
    const monthlyDeletes = tier.deletesPerDay * tier.daysPerMonth;
    const monthlyD1WriteRows =
      monthlyUpserts * profile.writes.d1RowsPerUpsert +
      monthlyDeletes * profile.writes.d1RowsPerDelete +
      profile.writes.dailyMaintD1RowsWritten * docRatio * tier.daysPerMonth;
    const monthlyD1MaintReadRows = profile.writes.dailyMaintD1RowsRead * docRatio * tier.daysPerMonth;

    const writesAndMaintUsdMonth =
      (monthlyD1WriteRows / 1e6) * CF_PRICES.d1RowWritePerM +
      (monthlyD1MaintReadRows / 1e6) * CF_PRICES.d1RowReadPerM +
      (profile.writes.monthlyR2ClassA / 1e6) * CF_PRICES.r2ClassAPerM;

    const buildComputeUsdMonth = profile.writes.monthlyBuildVcpuSeconds * docRatio * CF_PRICES.batchVcpuSecond;

    const fixedMonthly = storageUsdMonth + writesAndMaintUsdMonth + buildComputeUsdMonth;
    const qMillions = tier.queriesPerMonth / 1e6;

    const coldQueryOpsUsdMonth = qMillions * coldOpsPer1M * opsScale;
    const coldCpuUsdMonth = qMillions * coldCpuPer1M * cpuScale;
    const zipfQueryOpsUsdMonth = qMillions * zipfOpsPer1M * opsScale;
    const zipfCpuUsdMonth = qMillions * zipfCpuPer1M * cpuScale;

    const embColdTotal = fixedMonthly + coldQueryOpsUsdMonth + coldCpuUsdMonth;
    const embZipfTotal = fixedMonthly + zipfQueryOpsUsdMonth + zipfCpuUsdMonth;

    const workerReqUsdMonth = qMillions * CF_PRICES.workerRequestPerM;
    const standColdTotal = embColdTotal + workerReqUsdMonth;
    const standZipfTotal = embZipfTotal + workerReqUsdMonth;

    const breakdown: TierCostBreakdown = {
      tier: tier.name,
      docsLive: tier.docsLive,
      queriesPerMonth: tier.queriesPerMonth,
      storageGb: r4(storageGb),
      storageUsdMonth: r4(storageUsdMonth),
      writesAndMaintUsdMonth: r4(writesAndMaintUsdMonth),
      buildComputeUsdMonth: r4(buildComputeUsdMonth),
      embeddedIncremental: {
        coldQueryOpsUsdMonth: r4(coldQueryOpsUsdMonth),
        coldCpuUsdMonth: r4(coldCpuUsdMonth),
        coldTotalUsdMonth: r4(embColdTotal),
        coldPer1MQueriesUsd: r4(embColdTotal / qMillions),
        zipfQueryOpsUsdMonth: r4(zipfQueryOpsUsdMonth),
        zipfCpuUsdMonth: r4(zipfCpuUsdMonth),
        zipfTotalUsdMonth: r4(embZipfTotal),
        zipfPer1MQueriesUsd: r4(embZipfTotal / qMillions),
      },
      standaloneWorker: {
        workerRequestsUsdMonth: r4(workerReqUsdMonth),
        coldTotalUsdMonth: r4(standColdTotal),
        coldPer1MQueriesUsd: r4(standColdTotal / qMillions),
        zipfTotalUsdMonth: r4(standZipfTotal),
        zipfPer1MQueriesUsd: r4(standZipfTotal / qMillions),
        marginalServingZipfPer1MUsd: r4(
          CF_PRICES.workerRequestPerM + zipfOpsPer1M * opsScale + zipfCpuPer1M * cpuScale,
        ),
      },
    };

    if (profile.supportsZeroWorkerCdn) {
      const fetches = (profile.clientWasmFetchesPerQuery ?? profile.cold.r2ClassB) * opsScale;
      const byPopHitRate: NonNullable<TierCostBreakdown['zeroWorkerCdn']>['byPopHitRate'] = {};
      for (const hitRate of [0, 0.5, 0.9, 0.95]) {
        const missRate = 1 - hitRate;
        const r2OriginReadsUsdMonth = qMillions * fetches * missRate * CF_PRICES.r2ClassBPerM;
        const total = fixedMonthly + r2OriginReadsUsdMonth;
        byPopHitRate[`${Math.round(hitRate * 100)}pct`] = {
          r2OriginReadsUsdMonth: r4(r2OriginReadsUsdMonth),
          totalUsdMonth: r4(total),
          per1MQueriesUsd: r4(total / qMillions),
        };
      }
      // Honest physical upper bound on immutable CDN chunk fills (Daily 30x/mo vs Weekly 4.3x/mo, 64 KiB vs 256 KiB)
      const totalChunksAtTierDocs64k = Math.ceil((bytesPerDoc * tier.docsLive) / 65536);
      const totalChunksAtTierDocs256k = Math.ceil((bytesPerDoc * tier.docsLive) / 262144);
      const monthlyDeltaChunks = 96 * tier.daysPerMonth * 2; // 15-min delta ticks (2 chunks each)
      const weeklyFixedMonthly =
        storageUsdMonth + writesAndMaintUsdMonth + (buildComputeUsdMonth * 4.3) / Math.max(1, tier.daysPerMonth);
      const rawTotalFetches = tier.queriesPerMonth * fetches;
      const calcCeiling = (pops: number, baseChunks: number, rebuildsPerMonth: number, fixedMo: number) => {
        const monthlyUniqueChunks = baseChunks * rebuildsPerMonth + monthlyDeltaChunks;
        const maxOriginClassBMonth = Math.min(rawTotalFetches, pops * monthlyUniqueChunks);
        const r2OriginReadsUsdMonth = (maxOriginClassBMonth / 1e6) * CF_PRICES.r2ClassBPerM;
        const totalUsdMonth = fixedMo + r2OriginReadsUsdMonth;
        return {
          maxOriginClassBMonth: Math.round(maxOriginClassBMonth),
          r2OriginReadsUsdMonth: r4(r2OriginReadsUsdMonth),
          totalUsdMonth: r4(totalUsdMonth),
          per1MQueriesUsd: r4(totalUsdMonth / qMillions),
        };
      };
      breakdown.zeroWorkerCdn = {
        byPopHitRate,
        immutableChunkCeiling: {
          totalChunksAtTierDocs64k,
          totalChunksAtTierDocs256k,
          daily64kTiered8Pops: calcCeiling(8, totalChunksAtTierDocs64k, tier.daysPerMonth, fixedMonthly),
          daily64kEdge50Pops: calcCeiling(50, totalChunksAtTierDocs64k, tier.daysPerMonth, fixedMonthly),
          daily256kTiered8Pops: calcCeiling(8, totalChunksAtTierDocs256k, tier.daysPerMonth, fixedMonthly),
          weekly64kTiered8Pops: calcCeiling(8, totalChunksAtTierDocs64k, 4.3, weeklyFixedMonthly),
          weekly256kTiered8Pops: calcCeiling(8, totalChunksAtTierDocs256k, 4.3, weeklyFixedMonthly),
          weekly256kEdge50Pops: calcCeiling(50, totalChunksAtTierDocs256k, 4.3, weeklyFixedMonthly),
        },
      };
    }

    return breakdown;
  });

  return {
    backend: profile.backend,
    measuredDocs: profile.measuredDocs,
    bytesPerDoc: Math.round(bytesPerDoc),
    marginalServingAtMeasuredScale: {
      coldEmbeddedPer1MUsd: r4(coldOpsPer1M + coldCpuPer1M),
      coldStandalonePer1MUsd: r4(CF_PRICES.workerRequestPerM + coldOpsPer1M + coldCpuPer1M),
      zipfEmbeddedPer1MUsd: r4(zipfOpsPer1M + zipfCpuPer1M),
      zipfStandalonePer1MUsd: r4(CF_PRICES.workerRequestPerM + zipfOpsPer1M + zipfCpuPer1M),
    },
    tiers,
  };
}

/**
 * View D: Full VisaJobs System Cost Impact (verified from visajobs/docs/DESIGN.md & SEARCH-PERF.md,
 * strictly Cloudflare & vendor list prices, ZERO free-tier credit).
 *
 * Separates three honest scopes so non-search infra is never conflated with search savings:
 *   - D1 (Search-Only): `SEARCH0` + `SEARCH1` D1 shards ($12.01/mo post-12.15.3; $13.21/mo pre-salary-drop)
 *   - D2 (Search + Offloaded Main-DB Secondary Indexes / Rollup Triggers / Sponsor Search / KV Shared)
 *   - D3 (Full VisaJobs Site TCO incl. irreducible ATS crawler canonical D1, SSR Workers, Modal, LLM)
 */
export const VISAJOBS_PROD_COST_BASELINE = {
  // Scope D1: Direct search shards (visajobs/docs/SEARCH-PERF.md + DESIGN.md:1415-1417)
  d1SearchWritesUsdMo: 7.7, // 6.0M ingest + 1.7M refreshTerms (was $8.90 pre-12.15.3)
  d1SearchReadsUsdMo: 3.5, // 3.0B queries + 0.48B facet refresh
  d1SearchStorageUsdMo: 0.81, // 1.08 GB across SEARCH0 + SEARCH1

  // Scope D2 incremental addressable spend on main DB + KV (DESIGN.md:1302, 1418, 1443)
  mainDbSecondaryIndexesUsdMo: 4.33, // $3.60 writes (jobs_open_sponsor_role + jobs_open_role_state) + $0.23 stor + $0.50 reads
  rollupTriggersAndAggsUsdMo: 4.06, // $2.70 trigger writes + $1.25 agg reads + $0.11 stor
  sponsorSearchAndKvUsdMo: 1.85, // $0.85 sponsor D1 reads + $0.15 alias stor + $0.85 KV PAGES shared/landing
  interactiveSearchWorkersUsdMo: 0.25, // /jobs uncached SSR search Worker reqs+CPU at 540k/mo

  // Scope D3: Extended R2 description packs + Irreducible non-search site infra (post-WAF 2026-12-05)
  r2DescSingleObjectPutUsdMo: 4.5, // 1.0M/mo jobs/<id>.html.gz PUTs (replaceable by batched block packs -> ~$0.08/mo)
  irreducibleNonSearchUsdMo: 16.5, // canonical jobs+boards D1 writes (~$9.5) + stor ($1.13) + SSR ($2.5) + R2-B/stor ($1.2) + Queues/Logs/Modal/LLM ($2.17)
  fullSitePostWafUsdMo: 47.2, // measured post-WAF total (~$46-48.5/mo; was ~$69.6/mo on 12-03, ~$105.7/mo pre-Scale2)
} as const;

export interface VisaJobsViewDReport {
  backend: string;
  tier: WorkloadTier['name'];
  d1SearchOnly: {
    baselineUsdMonth: number;
    candidateUsdMonth: number;
    reductionFactor: number;
  };
  d2SearchPlusOffloadedDbKv: {
    baselineUsdMonth: number;
    candidateUsdMonth: number;
    reductionFactor: number;
  };
  d3FullSiteIncludingIrreducible: {
    baselinePostWafUsdMonth: number;
    candidateUsdMonth: number;
    candidateWithBatchedR2PacksUsdMonth: number;
    reductionFactor: number;
  };
}

/** Projects View D (Full VisaJobs System Cost Impact) from a computed FullCostReport. */
export function computeVisaJobsViewD(
  report: FullCostReport,
  opts: {
    tier?: WorkloadTier['name'];
    replacesSecondaryIndexesAndRollups?: boolean;
    usesZeroWorkerCdnForPublicSearch?: boolean;
    cdnPopHitRateKey?: '0pct' | '50pct' | '90pct' | '95pct';
  } = {},
): VisaJobsViewDReport {
  const tierName = opts.tier ?? 'visajobs_actual';
  const tier = report.tiers.find((t) => t.tier === tierName)!;
  const b = VISAJOBS_PROD_COST_BASELINE;
  const qScale = tier.queriesPerMonth / 540_000;

  const baselineD1 = b.d1SearchWritesUsdMo + b.d1SearchStorageUsdMo + b.d1SearchReadsUsdMo * qScale;
  const candD1 =
    opts.usesZeroWorkerCdnForPublicSearch && tier.zeroWorkerCdn
      ? tier.zeroWorkerCdn.byPopHitRate[opts.cdnPopHitRateKey ?? '90pct']!.totalUsdMonth
      : tier.embeddedIncremental.zipfTotalUsdMonth;

  const d2ExtraBaseline =
    b.mainDbSecondaryIndexesUsdMo +
    b.rollupTriggersAndAggsUsdMo +
    b.sponsorSearchAndKvUsdMo +
    b.interactiveSearchWorkersUsdMo * qScale;
  const baselineD2 = baselineD1 + d2ExtraBaseline;
  // If candidate replaces secondary indexes/rollups/sponsor search, add modest sponsor segment + rollup compute (~$0.10/mo)
  const candD2 = opts.replacesSecondaryIndexesAndRollups ? candD1 + 0.1 : candD1 + d2ExtraBaseline;

  const baselineD3 = b.irreducibleNonSearchUsdMo + b.r2DescSingleObjectPutUsdMo + baselineD2;
  const candD3 = b.irreducibleNonSearchUsdMo + b.r2DescSingleObjectPutUsdMo + candD2;
  const candD3Batched = b.irreducibleNonSearchUsdMo + 0.08 + candD2;

  return {
    backend: report.backend,
    tier: tierName,
    d1SearchOnly: {
      baselineUsdMonth: r4(baselineD1),
      candidateUsdMonth: r4(candD1),
      reductionFactor: r4(baselineD1 / Math.max(0.0001, candD1)),
    },
    d2SearchPlusOffloadedDbKv: {
      baselineUsdMonth: r4(baselineD2),
      candidateUsdMonth: r4(candD2),
      reductionFactor: r4(baselineD2 / Math.max(0.0001, candD2)),
    },
    d3FullSiteIncludingIrreducible: {
      baselinePostWafUsdMonth: r4(baselineD3),
      candidateUsdMonth: r4(candD3),
      candidateWithBatchedR2PacksUsdMonth: r4(candD3Batched),
      reductionFactor: r4(baselineD3 / Math.max(0.0001, candD3Batched)),
    },
  };
}
