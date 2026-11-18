/** Another Worker of yours calling the search service over a service binding (no HTTP, no API key). */
import type { Doc, SearchRequest, SearchResponse } from '@edge-search/core';

interface Env {
  SEARCH: { search(index: string, req: SearchRequest): Promise<SearchResponse<Doc>> };
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const q = new URL(req.url).searchParams.get('q') ?? '';
    const res = await env.SEARCH.search('products', { q, facets: ['brand'], limit: 10 });
    return Response.json({ total: res.total, names: res.hits.map((h) => h.doc?.name) });
  },
};
