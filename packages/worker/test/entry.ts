import { schema } from '@edge-search/core/testing';
import { hashEmbedder, MemoryVectorStore, type AiLike } from '@edge-search/hybrid';
import { createSearchWorker, type SearchWorkerEnv } from '../src/index.js';

export { SearchShard } from '../src/shard.js';

const app = createSearchWorker({
  bucket: 'DATA',
  maxBodyBytes: 256 * 1024,
  indexes: {
    products: { backend: 'd1', d1: ['DB'], schema, public: false },
    sharded: { backend: 'd1', d1: ['SHARD_0', 'SHARD_1'], schema },
    objects: { backend: 'durable-object', binding: 'SHARDS', shards: 2, schema },
    // moving shard 0 of 2 to another database (copy jobs run in mode off; test/move.test.ts covers the other modes)
    moving: {
      backend: 'd1',
      d1: ['SHARD_0', 'SHARD_1'],
      table: 'moving',
      schema,
      move: { d1: ['MOVE_0', 'SHARD_1'], mode: 'off' },
    },
    catalog: { backend: 'memory', bucket: 'DATA', source: 'sources/catalog/', schema, public: true },
    hybrid: {
      backend: 'd1',
      d1: ['SHARD_0', 'SHARD_1'],
      table: 'hybrid',
      schema,
      hybrid: {
        spaces: [
          { name: 'text', vectorize: 'TEXT_VECTORS', ai: 'AI', model: '@test/hash', dimensions: 64 },
          { name: 'image', vectorize: 'IMAGE_VECTORS', vectorField: 'imageVector', dimensions: 4 },
        ],
        metadata: { category: 'string', price: 'number' },
      },
    },
  },
});

// Vectorize and Workers AI have no local simulation: in-memory stand-ins, one per isolate.
const hash = hashEmbedder({ dimensions: 64 });
const ai: AiLike = { run: async (_m, input) => ({ data: await hash.embed(input.text as string[], 'document') }) };
export const stores = {
  TEXT_VECTORS: new MemoryVectorStore({ dimensions: 64 }),
  IMAGE_VECTORS: new MemoryVectorStore({ dimensions: 4 }),
};
const withFakes = (env: SearchWorkerEnv): SearchWorkerEnv => ({ ...env, ...stores, AI: ai });

export default {
  ...app.handler,
  fetch: (req: Request, env: SearchWorkerEnv, ctx: ExecutionContext) => app.handler.fetch(req, withFakes(env), ctx),
};
export class SearchService extends app.Rpc {
  constructor(ctx: ExecutionContext, env: SearchWorkerEnv) {
    super(ctx, withFakes(env));
  }
}
