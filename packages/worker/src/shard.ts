/**
 * `SearchShard`: a SQLite-backed Durable Object hosting one shard of one or more indexes. The search runs inside the
 * object, next to its data — one Worker → DO round trip per search, however many statements it takes.
 *
 * @module
 */
import { DurableObject } from 'cloudflare:workers';
import type { Doc, SearchRequest, SearchResponse, SearchSchema, WriteResult } from '@edge-search/core';
import { durableObjectDriver, SqliteIndex, type SqliteStats } from '@edge-search/sqlite';
import type { SqliteTuning } from './config.js';

/** What a shard needs to know about the index it serves (sent with every call; cheap, and keeps the DO stateless). */
export interface ShardSpec {
  name: string;
  schema: SearchSchema;
  sqlite?: SqliteTuning;
}

export class SearchShard extends DurableObject {
  private indexes = new Map<string, { key: string; ix: SqliteIndex }>();

  private index(spec: ShardSpec): SqliteIndex {
    const key = JSON.stringify([spec.schema, spec.sqlite ?? null]);
    const hit = this.indexes.get(spec.name);
    if (hit && hit.key === key) return hit.ix;
    const ix = new SqliteIndex({
      driver: durableObjectDriver(this.ctx.storage as never),
      name: spec.name,
      schema: spec.schema,
      ...(spec.sqlite ?? {}),
    });
    this.indexes.set(spec.name, { key, ix });
    return ix;
  }

  async search(spec: ShardSpec, req: SearchRequest): Promise<SearchResponse<Doc>> {
    return this.index(spec).search(req);
  }
  async upsert(spec: ShardSpec, docs: Doc[]): Promise<WriteResult> {
    return this.index(spec).upsert(docs);
  }
  async remove(spec: ShardSpec, ids: string[]): Promise<WriteResult> {
    return this.index(spec).remove(ids);
  }
  async get(spec: ShardSpec, ids: string[]): Promise<Doc[]> {
    return this.index(spec).get(ids);
  }
  async count(spec: ShardSpec): Promise<number> {
    return this.index(spec).count();
  }
  async stats(spec: ShardSpec): Promise<SqliteStats> {
    return this.index(spec).stats();
  }
  async maintain(spec: ShardSpec, what: { terms?: boolean; facets?: boolean }): Promise<Record<string, unknown>> {
    const ix = this.index(spec);
    const out: Record<string, unknown> = {};
    if (what.terms) out.terms = await ix.refreshTerms();
    if (what.facets) out.facets = await ix.refreshStats();
    return out;
  }
  /** One page of stored documents after `after` (insertion order), for exports. */
  async exportPage(spec: ShardSpec, after: number, limit: number): Promise<{ docs: Doc[]; next: number | null }> {
    const ix = this.index(spec);
    await ix.ready();
    const l = ix.layout;
    const rows = this.ctx.storage.sql
      .exec(`SELECT rid, body FROM ${l.docs} WHERE rid > ? ORDER BY rid LIMIT ?`, after, limit)
      .toArray();
    return {
      docs: rows.map((r) => JSON.parse(String(r.body)) as Doc),
      next: rows.length === limit ? Number(rows.at(-1)!.rid) : null,
    };
  }
}
