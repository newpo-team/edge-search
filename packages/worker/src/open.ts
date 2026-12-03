/**
 * Builds index objects from the worker config and bindings, once per isolate.
 *
 * @module
 */
import { readNdjsonObject, SearchError, type BlobStore, type Doc, type SearchIndex } from '@edge-search/core';
import { HybridIndex, workersAiEmbedder, type AiLike, type VectorStore } from '@edge-search/hybrid';
import { openMemoryIndex } from '@edge-search/memory';
import { ShardedIndex, type Shard } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';
import type { HybridConfig, IndexConfig, MemoryIndexConfig, SearchWorkerEnv } from './config.js';
import type { SearchShard, ShardSpec } from './shard.js';

/** An index plus the admin operations the HTTP API and cron need, whatever the backend. */
export interface OpenedIndex {
  name: string;
  config: IndexConfig;
  index: SearchIndex<Doc>;
  shardCount: number;
  stats(): Promise<Record<string, unknown>>;
  maintain(what: { terms?: boolean; facets?: boolean }): Promise<unknown>;
  /** Streams every stored document, shard by shard. */
  exportPages(): AsyncGenerator<{ shard: number; docs: Doc[] }>;
  /** One page of stored documents of one shard after position `after` (resumable scans: vector backfill). */
  exportPage(shard: number, after: number, limit: number): Promise<{ docs: Doc[]; next: number | null }>;
  /** The hybrid wrapper (same object as `index`) when the index config has `hybrid`. */
  hybrid?: HybridIndex<Doc>;
}

interface DONamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
}

const cache = new Map<string, { key: string; opened: OpenedIndex; at: number }>();

function binding<T>(env: SearchWorkerEnv, name: string, what: string): T {
  const b = env[name];
  if (!b) throw new SearchError('backend_error', `missing ${what} binding ${name}`);
  return b as T;
}

/** Drops a cached index (e.g. after a memory snapshot was rebuilt). */
export function forget(name: string): void {
  cache.delete(name);
}

/**
 * Opens (or reuses) an index. Durable Object stubs and D1 sessions belong to the request that created them, so
 * those layouts are rebuilt per call (cheap: no I/O); D1 and memory indexes are kept per isolate.
 */
export async function openConfigured(env: SearchWorkerEnv, name: string, config: IndexConfig): Promise<OpenedIndex> {
  if (config.backend === 'durable-object') return build(env, name, config);
  const key = JSON.stringify(config);
  const hit = cache.get(name);
  const memoryFresh = config.backend !== 'memory' || (hit && Date.now() - hit.at < 10_000);
  if (hit && hit.key === key && memoryFresh && !(config.backend === 'd1' && config.readReplicas)) return hit.opened;
  const opened = await build(env, name, config);
  cache.set(name, { key, opened, at: Date.now() });
  return opened;
}

async function build(env: SearchWorkerEnv, name: string, config: IndexConfig): Promise<OpenedIndex> {
  const opened = await buildKeyword(env, name, config);
  if (!config.hybrid) return opened;
  const hybrid = hybridIndex(env, opened.index, config.hybrid);
  return { ...opened, index: hybrid, hybrid };
}

/** Wraps a keyword index with the configured vector spaces (Vectorize + Workers AI bindings). */
export function hybridIndex(env: SearchWorkerEnv, keyword: SearchIndex<Doc>, h: HybridConfig): HybridIndex<Doc> {
  return new HybridIndex<Doc>({
    keyword,
    spaces: h.spaces.map((s) => ({
      name: s.name,
      store: binding<VectorStore>(env, s.vectorize, 'Vectorize'),
      embedder: s.ai
        ? workersAiEmbedder(binding<AiLike>(env, s.ai, 'Workers AI'), {
            model: s.model,
            dimensions: s.dimensions,
            queryPrefix: s.queryPrefix,
            documentPrefix: s.documentPrefix,
          })
        : undefined,
      embed: s.embed,
      vectorField: s.vectorField,
      dimensions: s.dimensions,
      weight: s.weight,
      minScore: s.minScore,
      onMissing: s.onMissing,
    })),
    tenant: h.tenant,
    metadata: h.metadata,
    fusion: h.fusion,
    defaultMode: h.defaultMode,
  });
}

async function buildKeyword(env: SearchWorkerEnv, name: string, config: IndexConfig): Promise<OpenedIndex> {
  if (config.backend === 'd1') {
    const dbs = config.d1.map((b) => binding<D1Like>(env, b, 'D1'));
    const shards = config.d1.map((b) => {
      let db = binding<D1Like & { withSession?: (c: string) => D1Like }>(env, b, 'D1');
      if (config.readReplicas && db.withSession) db = db.withSession('first-unconstrained') as typeof db;
      return new SqliteIndex({
        driver: d1Driver(db),
        name: config.table ?? name,
        schema: config.schema,
        ...(config.sqlite ?? {}),
      });
    });
    const index =
      shards.length === 1
        ? shards[0]!
        : new ShardedIndex({ name, schema: config.schema, shards, timeoutMs: config.timeoutMs });
    return {
      name,
      config,
      index,
      shardCount: shards.length,
      async stats() {
        const per = await Promise.all(shards.map((s) => s.stats()));
        return { backend: 'd1', shards: per, docs: per.reduce((a, s) => a + s.docs, 0) };
      },
      async maintain(what) {
        return Promise.all(
          shards.map(async (s) => ({
            ...(what.terms ? { terms: await s.refreshTerms() } : {}),
            ...(what.facets ? { facets: await s.refreshStats() } : {}),
          })),
        );
      },
      async *exportPages() {
        for (let i = 0; i < shards.length; i++)
          for await (const docs of shards[i]!.export(1000)) yield { shard: i, docs };
      },
      async exportPage(shard, after, limit) {
        const s = shards[shard];
        if (!s) return { docs: [], next: null };
        await s.ready();
        const [r] = await dbs[shard]!.batch([
          dbs[shard]!.prepare(`SELECT rid, body FROM ${s.layout.docs} WHERE rid > ? ORDER BY rid LIMIT ?`).bind(
            after,
            limit,
          ),
        ]);
        const rows = r?.results ?? [];
        return {
          docs: rows.map((x) => JSON.parse(String(x.body)) as Doc),
          next: rows.length === limit ? Number(rows.at(-1)!.rid) : null,
        };
      },
    };
  }

  if (config.backend === 'durable-object') {
    const ns = binding<DONamespaceLike>(env, config.binding, 'Durable Object namespace');
    const spec: ShardSpec = { name, schema: config.schema, sqlite: config.sqlite };
    const stubs = Array.from(
      { length: config.shards },
      (_, i) => ns.get(ns.idFromName(`${name}:${i}`)) as unknown as Rpc<SearchShard>,
    );
    const shards: Shard<Doc>[] = stubs.map((s) => ({
      search: (req) => s.search(spec, req ?? {}),
      upsert: (docs) => s.upsert(spec, [...docs]),
      remove: (ids) => s.remove(spec, [...ids]),
      get: (ids) => s.get(spec, [...ids]),
      count: () => s.count(spec),
    }));
    const index: SearchIndex<Doc> =
      shards.length === 1
        ? {
            backend: 'sqlite',
            name,
            schema: config.schema,
            version: '0',
            ...shards[0]!,
          }
        : new ShardedIndex({ name, schema: config.schema, shards, timeoutMs: config.timeoutMs });
    return {
      name,
      config,
      index,
      shardCount: shards.length,
      async stats() {
        const per = await Promise.all(stubs.map((s) => s.stats(spec)));
        return { backend: 'durable-object', shards: per, docs: per.reduce((a, s) => a + s.docs, 0) };
      },
      maintain: (what) => Promise.all(stubs.map((s) => s.maintain(spec, what))),
      async *exportPages() {
        for (let i = 0; i < stubs.length; i++) {
          let after: number | null = 0;
          while (after !== null) {
            const page: { docs: Doc[]; next: number | null } = await stubs[i]!.exportPage(spec, after, 1000);
            if (page.docs.length) yield { shard: i, docs: page.docs };
            after = page.next;
          }
        }
      },
      exportPage: (shard, after, limit) =>
        stubs[shard] ? stubs[shard]!.exportPage(spec, after, limit) : Promise.resolve({ docs: [], next: null }),
    };
  }

  return openMemory(env, name, config);
}

/** Key of the pointer object naming the current snapshot version of a memory index. */
export const currentKey = (name: string): string => `${name}/CURRENT`;

async function openMemory(env: SearchWorkerEnv, name: string, config: MemoryIndexConfig): Promise<OpenedIndex> {
  const bucket = binding<BlobStore>(env, config.bucket, 'R2');
  const ptr = await bucket.get(currentKey(name));
  const version = ptr ? new TextDecoder().decode(await ptr.arrayBuffer()).trim() : 'empty';
  const index = await openMemoryIndex<Doc>(
    { version, store: bucket, load: () => loadSource(bucket, config.source) },
    name,
    config.schema,
  );
  return {
    name,
    config,
    index,
    shardCount: 1,
    async stats() {
      return { backend: 'memory', version, docs: await index.count() };
    },
    async maintain() {
      return { skipped: 'memory indexes have nothing to maintain' };
    },
    async *exportPages() {
      for await (const docs of index.export(1000)) yield { shard: 0, docs };
    },
    async exportPage(shard, after, limit) {
      const docs = shard === 0 ? index.toSnapshot().docs.slice(after, after + limit) : [];
      return { docs, next: docs.length === limit ? after + limit : null };
    },
  };
}

/**
 * Reads every NDJSON (or .ndjson.gz) object under a prefix, in key order, streaming each object (gunzip + line split
 * as bytes arrive): only the parsed documents are held, which the memory index needs anyway.
 */
export async function loadSource(bucket: BlobStore, prefix: string): Promise<Doc[]> {
  if (!bucket.list) throw new SearchError('backend_error', 'memory source needs a listable bucket');
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const docs: Doc[] = [];
  for (const key of keys.sort()) {
    if (!/\.ndjson(\.gz)?$/.test(key)) continue;
    for await (const d of readNdjsonObject<Doc>(bucket, key)) docs.push(d);
  }
  return docs;
}

type Rpc<T> = {
  [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never;
};
