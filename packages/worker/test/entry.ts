import { schema } from '@edge-search/core/testing';
import { createSearchWorker } from '../src/index.js';

export { SearchShard } from '../src/shard.js';

const app = createSearchWorker({
  bucket: 'DATA',
  maxBodyBytes: 256 * 1024,
  indexes: {
    products: { backend: 'd1', d1: ['DB'], schema, public: false },
    sharded: { backend: 'd1', d1: ['SHARD_0', 'SHARD_1'], schema },
    objects: { backend: 'durable-object', binding: 'SHARDS', shards: 2, schema },
    catalog: { backend: 'memory', bucket: 'DATA', source: 'sources/catalog/', schema, public: true },
  },
});

export default app.handler;
export class SearchService extends app.Rpc {}
