/**
 * `@edge-search/worker` — a ready-to-deploy search Worker: HTTP API, service-binding RPC, API keys, Durable Object
 * shards, R2-staged bulk ingestion through Queues, R2 exports and a maintenance cron.
 *
 *   // src/index.ts of your worker
 *   import { createSearchWorker, SearchShard } from '@edge-search/worker';
 *   export { SearchShard };
 *   const app = createSearchWorker({ indexes: { jobs: { backend: 'd1', d1: ['SHARD_0', 'SHARD_1'], schema } } });
 *   export default app.handler;
 *   export class Search extends app.Rpc {}
 *
 * @packageDocumentation
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Doc, SearchRequest, SearchResponse, WriteResult } from '@edge-search/core';
import { checkConfig, type SearchWorkerConfig, type SearchWorkerEnv } from './config.js';
import { handleHttp, type HttpContext } from './http.js';
import { ingestObject, type IngestMessage } from './ingest.js';
import { openConfigured } from './open.js';

export { SearchShard, type ShardSpec } from './shard.js';
export { checkConfig } from './config.js';
export type * from './config.js';
export { handleHttp, searchFromQuery, HttpError } from './http.js';
export { enqueue, exportIndex, ingestObject, listObjects, type IngestMessage } from './ingest.js';
export { openConfigured, loadSource, type OpenedIndex } from './open.js';

interface QueueBatch {
  messages: Array<{ body: IngestMessage; ack(): void; retry(o?: { delaySeconds?: number }): void; attempts: number }>;
}

export function createSearchWorker(config: SearchWorkerConfig | ((env: SearchWorkerEnv) => SearchWorkerConfig)) {
  const resolve = (env: SearchWorkerEnv) => checkConfig(typeof config === 'function' ? config(env) : config);

  const open = (env: SearchWorkerEnv, index: string) => {
    const c = resolve(env);
    const ix = c.indexes[index];
    if (!ix) throw new Error(`no index named ${index}`);
    return openConfigured(env, index, ix);
  };

  const handler = {
    fetch(req: Request, env: SearchWorkerEnv, ctx: HttpContext): Promise<Response> {
      return handleHttp(req, env, ctx, resolve(env));
    },

    /** Queue consumer: one message = one R2 NDJSON object to ingest. */
    async queue(batch: QueueBatch, env: SearchWorkerEnv): Promise<void> {
      const c = resolve(env);
      const bucket = c.bucket ? (env[c.bucket] as Parameters<typeof ingestObject>[0]) : undefined;
      for (const m of batch.messages) {
        try {
          if (!bucket) throw new Error('no bucket configured');
          const r = await ingestObject(bucket, m.body.key, await open(env, m.body.index));
          console.log('edge-search ingest', m.body.index, m.body.key, r);
          m.ack();
        } catch (e) {
          console.error('edge-search ingest failed', m.body, String(e));
          m.retry({ delaySeconds: Math.min(300, 10 * 2 ** m.attempts) });
        }
      }
    },

    /** Cron: refresh typo vocabularies and facet counts of sqlite-backed indexes. */
    async scheduled(_event: unknown, env: SearchWorkerEnv): Promise<void> {
      const c = resolve(env);
      if (c.maintenanceOnCron === false) return;
      for (const [name, ix] of Object.entries(c.indexes)) {
        if (ix.backend === 'memory') continue;
        try {
          await (await openConfigured(env, name, ix)).maintain({ terms: true, facets: true });
        } catch (e) {
          console.error('edge-search maintenance failed', name, String(e));
        }
      }
    },
  };

  /** Service-binding RPC: `env.SEARCH.search('jobs', { q })`. Callers on a service binding are trusted (no key). */
  class Rpc extends WorkerEntrypoint<SearchWorkerEnv> {
    async search(index: string, req: SearchRequest = {}): Promise<SearchResponse<Doc>> {
      return (await open(this.env, index)).index.search(req);
    }
    async upsert(index: string, docs: Doc[]): Promise<WriteResult> {
      return (await open(this.env, index)).index.upsert(docs);
    }
    async remove(index: string, ids: string[]): Promise<WriteResult> {
      return (await open(this.env, index)).index.remove(ids);
    }
    async get(index: string, ids: string[]): Promise<Doc[]> {
      return (await open(this.env, index)).index.get(ids);
    }
    async count(index: string): Promise<number> {
      return (await open(this.env, index)).index.count();
    }
    async stats(index: string): Promise<Record<string, unknown>> {
      return (await open(this.env, index)).stats();
    }
  }

  return { handler, Rpc };
}
