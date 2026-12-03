/**
 * Embedders: Workers AI text embedding models, plus a per-isolate cache for query embeddings.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import type { AiLike, Embedder } from './types.js';

/** Known Workers AI text embedding models: output dimensions, input key and recommended instruction prefixes. */
export const WORKERS_AI_MODELS: Record<
  string,
  { dimensions: number; input: 'text' | 'input'; queryPrefix?: string; documentPrefix?: string }
> = {
  '@cf/baai/bge-small-en-v1.5': {
    dimensions: 384,
    input: 'text',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
  },
  '@cf/baai/bge-base-en-v1.5': {
    dimensions: 768,
    input: 'text',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
  },
  '@cf/baai/bge-large-en-v1.5': {
    dimensions: 1024,
    input: 'text',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
  },
  '@cf/baai/bge-m3': { dimensions: 1024, input: 'text' },
  '@cf/qwen/qwen3-embedding-0.6b': {
    dimensions: 1024,
    input: 'text',
    queryPrefix: 'Instruct: Given a search query, retrieve relevant video clip descriptions\nQuery: ',
  },
  '@cf/google/embeddinggemma-2': {
    dimensions: 768,
    input: 'input',
    queryPrefix: 'task: search result | query: ',
    documentPrefix: 'title: none | text: ',
  },
};

export const DEFAULT_EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';

export interface WorkersAiEmbedderOptions {
  /** Model id (default `@cf/baai/bge-base-en-v1.5`, 768 dimensions). */
  model?: string;
  /** Output dimensions (required for models not in {@link WORKERS_AI_MODELS}). */
  dimensions?: number;
  /** Texts per AI call (default 100). */
  batchSize?: number;
  /** Texts are cut to this many characters before embedding (default 2,000 ≈ 500 tokens, bge's input limit). */
  maxChars?: number;
  /** Prepended to queries (default: the model's recommended instruction, if any). `''` turns it off. */
  queryPrefix?: string;
  /** Prepended to documents (default: the model's recommendation, if any). */
  documentPrefix?: string;
  /** Extra model inputs (e.g. `{ pooling: 'cls' }` for bge models). Changing them requires re-embedding. */
  inputs?: Record<string, unknown>;
  /** Query embeddings cached per isolate (default 512; 0 = off). */
  cacheSize?: number;
}

/** Reads `{ data: number[][] }` (bge, qwen) or OpenAI-style `{ data: [{ embedding }] }` (embeddinggemma). */
export function parseEmbeddings(out: unknown, expected: number): number[][] {
  const data = (out as { data?: unknown })?.data;
  if (!Array.isArray(data) || data.length !== expected)
    throw new SearchError(
      'backend_error',
      `embedding model returned ${Array.isArray(data) ? data.length : 'no'} vectors for ${expected} texts`,
    );
  return data.map((v: unknown) => {
    const vec = Array.isArray(v) ? v : (v as { embedding?: unknown })?.embedding;
    if (!Array.isArray(vec)) throw new SearchError('backend_error', 'embedding model returned an unexpected shape');
    return vec as number[];
  });
}

/**
 * An {@link Embedder} on a Workers AI binding (`env.AI`).
 *
 *   const embedder = workersAiEmbedder(env.AI);                           // bge-base-en-v1.5, 768 dims
 *   const multi = workersAiEmbedder(env.AI, { model: '@cf/baai/bge-m3' }); // multilingual, 1024 dims
 */
export function workersAiEmbedder(ai: AiLike, o: WorkersAiEmbedderOptions = {}): Embedder {
  const model = o.model ?? DEFAULT_EMBEDDING_MODEL;
  const known = WORKERS_AI_MODELS[model];
  const dimensions = o.dimensions ?? known?.dimensions;
  if (!dimensions) throw new SearchError('invalid_schema', `unknown embedding model ${model}: pass dimensions`);
  const input = known?.input ?? 'text';
  const batch = Math.max(1, o.batchSize ?? 100);
  const maxChars = o.maxChars ?? 2000;
  const qp = o.queryPrefix ?? known?.queryPrefix ?? '';
  const dp = o.documentPrefix ?? known?.documentPrefix ?? '';
  const embedder: Embedder = {
    model,
    dimensions,
    async embed(texts, kind) {
      const prefix = kind === 'query' ? qp : dp;
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batch) {
        const chunk = texts.slice(i, i + batch).map((t) => prefix + t.slice(0, maxChars));
        let res: unknown;
        try {
          res = await ai.run(model, { ...(o.inputs ?? {}), [input]: chunk });
        } catch (e) {
          throw new SearchError('backend_error', `Workers AI ${model}: ${e instanceof Error ? e.message : String(e)}`);
        }
        for (const v of parseEmbeddings(res, chunk.length)) {
          if (v.length !== dimensions)
            throw new SearchError('backend_error', `${model} returned ${v.length} dimensions, expected ${dimensions}`);
          out.push(v);
        }
      }
      return out;
    },
  };
  return o.cacheSize === 0
    ? embedder
    : cachedEmbedder(embedder, o.cacheSize ?? 512, `${qp}|${JSON.stringify(o.inputs ?? null)}`);
}

/** Query vectors shared by every embedder in the isolate, keyed by model + variant + text (LRU). */
const queryCache = new Map<string, number[]>();

/** Wraps an embedder so repeated query texts (search-as-you-type, popular queries) skip the model call. */
export function cachedEmbedder(
  inner: Embedder,
  size = 512,
  variant = '',
): Embedder & { isCached(text: string): boolean } {
  const key = (t: string) => `${inner.model}\u0000${variant}\u0000${t}`;
  return {
    model: inner.model,
    dimensions: inner.dimensions,
    isCached: (t) => queryCache.has(key(t)),
    async embed(texts, kind) {
      if (kind !== 'query' || size <= 0) return inner.embed(texts, kind);
      const out: (number[] | undefined)[] = texts.map((t) => {
        const v = queryCache.get(key(t));
        if (v) {
          queryCache.delete(key(t)); // refresh LRU position
          queryCache.set(key(t), v);
        }
        return v;
      });
      const missing = texts.filter((_, i) => !out[i]);
      if (missing.length) {
        const fresh = await inner.embed(missing, kind);
        let j = 0;
        texts.forEach((t, i) => {
          if (out[i]) return;
          out[i] = fresh[j++]!;
          queryCache.set(key(t), out[i]!);
          while (queryCache.size > size) queryCache.delete(queryCache.keys().next().value!);
        });
      }
      return out as number[][];
    },
  };
}

/** Clears the per-isolate query-vector cache (tests). */
export function clearQueryCache(): void {
  queryCache.clear();
}
