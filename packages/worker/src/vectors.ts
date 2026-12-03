/**
 * Vector maintenance for hybrid indexes: resumable backfill of an existing keyword index into its vector spaces, and
 * streamed writes of vectors computed elsewhere.
 *
 * Backfill walks the stored documents shard by shard in insertion order, a page at a time, and embeds + upserts each
 * page (`HybridIndex.indexVectors`). A call processes at most `maxDocs` documents and returns a cursor
 * (`{ shard, after }`) to resume from; with a queue binding the consumer re-enqueues the cursor until the walk ends,
 * so a whole index is backfilled in the background. Upserts are idempotent: re-running a chunk is harmless.
 *
 * @module
 */
import { readNdjson, SearchError } from '@edge-search/core';
import type { SpaceWriteResult } from '@edge-search/hybrid';
import type { OpenedIndex } from './open.js';

export interface BackfillCursor {
  shard: number;
  /** Position within the shard (sqlite rowid, memory offset) after which to continue. */
  after: number;
}

export interface BackfillOptions {
  cursor?: BackfillCursor | null;
  /** Documents per call (default 1,000). */
  maxDocs?: number;
  /** Documents per page read and embedded together (default 200). */
  pageSize?: number;
  /** Only these spaces (default: every space with an embedder). */
  spaces?: string[];
}

export interface BackfillResult {
  docs: number;
  vectors: Record<string, SpaceWriteResult>;
  /** Pass back as `cursor` to continue; null when every shard is done. */
  next: BackfillCursor | null;
}

function hybridOf(ix: OpenedIndex) {
  if (!ix.hybrid) throw new SearchError('invalid_request', `index ${ix.name} has no hybrid configuration`);
  return ix.hybrid;
}

/** Embeds and writes vectors for up to `maxDocs` stored documents, starting at `cursor`. */
export async function backfillChunk(ix: OpenedIndex, o: BackfillOptions = {}): Promise<BackfillResult> {
  const hybrid = hybridOf(ix);
  const maxDocs = Math.max(1, o.maxDocs ?? 1000);
  const pageSize = Math.max(1, Math.min(1000, o.pageSize ?? 200));
  let { shard, after } = o.cursor ?? { shard: 0, after: 0 };
  let docs = 0;
  const vectors: Record<string, SpaceWriteResult> = {};
  while (shard < ix.shardCount && docs < maxDocs) {
    const page = await ix.exportPage(shard, after, Math.min(pageSize, maxDocs - docs));
    if (page.docs.length) {
      const r = await hybrid.indexVectors(page.docs, { spaces: o.spaces });
      docs += page.docs.length;
      for (const [k, v] of Object.entries(r)) {
        const t = (vectors[k] ??= { upserted: 0, deleted: 0, embedded: 0, mutationIds: [] });
        t.upserted += v.upserted;
        t.deleted += v.deleted;
        t.embedded += v.embedded;
        t.mutationIds.push(...v.mutationIds);
      }
    }
    if (page.next === null) {
      shard++;
      after = 0;
    } else after = page.next;
  }
  return { docs, vectors, next: shard < ix.shardCount ? { shard, after } : null };
}

/**
 * Writes vectors you computed (`{"id", "values"}` per line, NDJSON) into one space, streaming the body and writing
 * `batch` vectors at a time. Ids not in the keyword index are skipped and counted in `missing`.
 */
export async function writeVectorStream(
  ix: OpenedIndex,
  space: string,
  body: ReadableStream<Uint8Array>,
  batch = 500,
): Promise<{ upserted: number; missing: number; missingIds: string[]; mutationIds: string[] }> {
  const hybrid = hybridOf(ix);
  const out = { upserted: 0, missing: 0, missingIds: [] as string[], mutationIds: [] as string[] };
  let buf: Array<{ id: string; values: number[] }> = [];
  const flush = async () => {
    if (!buf.length) return;
    const r = await hybrid.setVectors(space, buf);
    out.upserted += r.upserted;
    out.missing += r.missing.length;
    if (out.missingIds.length < 100) out.missingIds.push(...r.missing.slice(0, 100 - out.missingIds.length));
    out.mutationIds.push(...r.mutationIds);
    buf = [];
  };
  for await (const line of readNdjson<{ id: string; values: number[] }>(body)) {
    if (!line || typeof line !== 'object' || line.id === undefined || !Array.isArray(line.values))
      throw new SearchError('invalid_request', 'each line needs {"id", "values": [numbers]}');
    buf.push({ id: String(line.id), values: line.values });
    if (buf.length >= batch) await flush();
  }
  await flush();
  return out;
}
