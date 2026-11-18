/**
 * The ready-made entry point: configuration comes from the SEARCH_CONFIG variable (JSON), so the Worker deploys with
 * nothing but a wrangler.jsonc. See wrangler.example.jsonc.
 */
import { createSearchWorker } from './index.js';
import type { SearchWorkerConfig, SearchWorkerEnv } from './config.js';

export { SearchShard } from './shard.js';

const app = createSearchWorker((env: SearchWorkerEnv) => {
  if (!env.SEARCH_CONFIG) throw new Error('set the SEARCH_CONFIG variable (JSON) — see wrangler.example.jsonc');
  return (
    typeof env.SEARCH_CONFIG === 'string' ? JSON.parse(env.SEARCH_CONFIG) : env.SEARCH_CONFIG
  ) as SearchWorkerConfig;
});

export default app.handler;
export class SearchService extends app.Rpc {}
