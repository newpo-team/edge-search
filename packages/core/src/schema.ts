/**
 * Schema validation and the resolved form backends work with.
 *
 * @module
 */
import { SearchError } from './errors.js';
import { hash53 } from './hash.js';
import { resolveRanking } from './ranking.js';
import { createAnalyzer, type Analyzer } from './text.js';
import type { Doc, SearchSchema } from './types.js';

/** A schema checked and pre-digested for fast use by backends. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- D documents the document type the schema describes.
export interface ResolvedSchema<D extends Doc = Doc> {
  readonly source: SearchSchema;
  readonly id: string;
  /** Text fields in declaration order (index 0 = head). */
  readonly textFields: readonly string[];
  /** Weight per text field, same order. */
  readonly weights: readonly number[];
  readonly filterable: ReadonlySet<string>;
  readonly facets: ReadonlySet<string>;
  readonly sortable: ReadonlySet<string>;
  /** Stored fields, or null for "the whole document". */
  readonly stored: readonly string[] | null;
  readonly analyzer: Analyzer;
  /** Stable hash of everything that affects how documents are indexed. */
  readonly fingerprint: string;
}

// eslint-disable-next-line no-control-regex -- field names must not contain control characters
const NAME_RE = /^[^"\\\u0000-\u001f]{1,64}$/;

/** Validates a schema and resolves it. Throws `SearchError('invalid_schema')` with a precise message. */
export function resolveSchema<D extends Doc>(schema: SearchSchema<D>): ResolvedSchema<D> {
  const bad = (m: string): never => {
    throw new SearchError('invalid_schema', m);
  };
  if (!schema || typeof schema !== 'object') bad('schema must be an object');
  if (typeof schema.id !== 'string' || !schema.id) bad('schema.id must name the id field');
  const fields = Object.entries(schema.fields ?? {});
  if (!fields.length) bad('schema.fields needs at least one text field');
  const weights = fields.map(([name, f]) => {
    if (!NAME_RE.test(name)) bad(`invalid field name ${JSON.stringify(name)}`);
    const w = f?.weight ?? 1;
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) bad(`field ${name}: weight must be a positive number`);
    return w;
  });
  const list = (key: 'filterable' | 'facets' | 'sortable' | 'stored') => {
    const v = schema[key];
    if (v === undefined) return [];
    if (!Array.isArray(v)) bad(`schema.${key} must be an array of field names`);
    for (const n of v as string[])
      if (typeof n !== 'string' || !NAME_RE.test(n)) bad(`schema.${key}: invalid field ${JSON.stringify(n)}`);
    return [...new Set(v as string[])];
  };
  const filterable = list('filterable');
  const facets = list('facets');
  const sortable = list('sortable');
  const stored = schema.stored ? [...new Set([schema.id, ...list('stored')])] : null;
  if (schema.geo !== undefined) {
    const g = schema.geo;
    if (
      !g ||
      typeof g.lat !== 'string' ||
      typeof g.lng !== 'string' ||
      !NAME_RE.test(g.lat) ||
      !NAME_RE.test(g.lng) ||
      g.lat === g.lng
    )
      bad('schema.geo needs two distinct field names: { lat, lng }');
  }
  const analyzer = createAnalyzer(schema.text);
  const fingerprint = hash53(
    JSON.stringify({
      id: schema.id,
      fields: fields.map(([n]) => n),
      filterable: [...filterable].sort(),
      sortable: [...sortable].sort(),
      geo: schema.geo ?? null,
      text: { ...analyzer.options, synonyms: undefined },
    }),
  ).toString(36);
  const resolved: ResolvedSchema<D> = {
    source: schema as unknown as SearchSchema,
    id: schema.id,
    textFields: fields.map(([n]) => n),
    weights,
    filterable: new Set(filterable),
    facets: new Set(facets),
    sortable: new Set(sortable),
    stored,
    analyzer,
    fingerprint,
  };
  // Validate default ranking now: a bad schema should fail at startup, not on the first query.
  try {
    resolveRanking(resolved, {});
  } catch (e) {
    bad(`schema.ranking: ${(e as Error).message}`);
  }
  return resolved;
}

/** The id of a document as a string; throws on a missing id. */
export function docId<D extends Doc>(schema: ResolvedSchema<D>, d: Doc): string {
  const v = d[schema.id];
  if (v === undefined || v === null || v === '' || typeof v === 'object')
    throw new SearchError('invalid_request', `document without a scalar ${schema.id}`);
  return String(v);
}

/** The stored part of a document (`schema.stored`), or the document itself. */
export function storedPart<D extends Doc>(schema: ResolvedSchema<D>, d: D): D {
  if (!schema.stored) return d;
  const out: Doc = {};
  for (const k of schema.stored) if (k in d) out[k] = d[k];
  return out as D;
}

/** Applies a request's `fields` projection. */
export function project<D extends Doc>(d: D | undefined, fields: readonly string[] | undefined): D | undefined {
  if (!d || !fields) return d;
  if (!fields.length) return undefined;
  const out: Doc = {};
  for (const k of fields) if (k in d) out[k] = d[k];
  return out as D;
}
