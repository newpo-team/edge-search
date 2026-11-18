/**
 * A job board on one D1 database with the sqlite (FTS5) backend: search, typeahead, filters, facets, cursors and a
 * nightly maintenance cron. Writes come from your ingestion code (here: POST /jobs with a shared secret).
 */
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import type { SearchSchema } from '@edge-search/core';

type Job = {
  id: string;
  title: string;
  company: string;
  skills: string[];
  description: string;
  state: string;
  remote: boolean;
  salary_max: number;
  posted_day: number;
};

interface Env {
  JOBS: D1Database;
  WRITE_KEY: string;
}

const schema: SearchSchema<Job> = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, skills: { weight: 2 }, description: { weight: 1 } },
  filterable: ['company', 'state', 'remote'],
  facets: ['state', 'company'],
  sortable: ['posted_day', 'salary_max'],
};

// D1 bindings are stable across requests: keep one index per isolate.
let index: SqliteIndex<Job> | undefined;
const jobs = (env: Env) => (index ??= new SqliteIndex<Job>({ driver: d1Driver(env.JOBS), name: 'jobs', schema }));

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/search') {
      const p = url.searchParams;
      const typing = p.get('typing') === '1';
      const res = await jobs(env).search({
        q: p.get('q') ?? '',
        prefix: typing, // complete the last word only while the user is typing
        limit: typing ? 8 : 20,
        cursor: p.get('cursor') ?? undefined,
        filters: {
          state: p.get('state') ?? undefined,
          remote: p.get('remote') ? p.get('remote') === '1' : undefined,
          salary_max: p.get('minSalary') ? { gte: Number(p.get('minSalary')) } : undefined,
        },
        sort: p.get('sort') === 'newest' ? [{ field: 'posted_day', dir: 'desc' }] : undefined,
        facets: typing ? undefined : ['state'],
        highlight: !typing,
        fields: typing ? ['title', 'company'] : undefined,
      });
      return Response.json(res);
    }
    if (url.pathname === '/jobs' && req.method === 'POST') {
      if (req.headers.get('authorization') !== `Bearer ${env.WRITE_KEY}`)
        return new Response('forbidden', { status: 403 });
      return Response.json(await jobs(env).upsert((await req.json()) as Job[]));
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(_e: ScheduledController, env: Env): Promise<void> {
    await jobs(env).refreshTerms(); // typo vocabulary
    await jobs(env).refreshStats(); // whole-index facet counts
  },
};
