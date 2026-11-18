/**
 * Builds index objects from the worker config and bindings, once per isolate.
 *
 * @module
 */
import { gunzipText, readNdjson, SearchError, type BlobStore, type Doc, type SearchIndex } from '@edge-search/core';
import { openMemoryIndex } from '@edge-search/memory';
import { ShardedIndex, type Shard } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';
import type { IndexConfig, MemoryIndexConfig, SearchWorkerEnv } from './config.js';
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
  if (config.backend === 'd1') {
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
      const snap = index.toSnapshot();
      for (let i = 0; i < snap.docs.length; i += 1000) yield { shard: 0, docs: snap.docs.slice(i, i + 1000) };
    },
  };
}

/** Reads every NDJSON (or .ndjson.gz) object under a prefix, in key order. */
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
    const obj = await bucket.get(key);
    if (!obj) continue;
    const buf = await obj.arrayBuffer();
    const text = key.endsWith('.gz') ? await gunzipText(buf) : new TextDecoder().decode(buf);
    const stream = new Blob([text]).stream() as ReadableStream<Uint8Array>;
    for await (const d of readNdjson<Doc>(stream)) docs.push(d);
  }
  return docs;
}

type Rpc<T> = {
  [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never;
};
