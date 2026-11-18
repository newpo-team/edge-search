/** The search service: @edge-search/worker with four Durable Object shards (config in wrangler.jsonc). */
import { createSearchWorker, SearchRpc, SearchShard, type SearchWorkerConfig } from '@edge-search/worker';

export { SearchShard };

const app = createSearchWorker((env) => JSON.parse(env.SEARCH_CONFIG as string) as SearchWorkerConfig);
export default app.handler;
export class SearchService extends SearchRpc {}
