/**
 * Filter normalization (shared validation for every backend) and in-memory evaluation.
 *
 * @module
 */
import { SearchError } from './errors.js';
import type { ResolvedSchema } from './schema.js';
import { valuesOf } from './text.js';
import type { Doc, FilterCondition, RangeCondition, Scalar } from './types.js';

export type KeywordFilter = { field: string; op: 'all' | 'any' | 'not'; values: string[] };
export type RangeFilter = { field: string; op: 'range' } & RangeCondition;
export type NormalizedFilter = KeywordFilter | RangeFilter;

const RANGE_KEYS = ['gt', 'gte', 'lt', 'lte'] as const;

function isRange(c: unknown): c is RangeCondition {
  return !!c && typeof c === 'object' && !Array.isArray(c) && RANGE_KEYS.some((k) => k in (c as object));
}

const scalars = (field: string, v: unknown): string[] => {
  if (!Array.isArray(v)) throw new SearchError('invalid_request', `filter ${field}: expected an array of values`);
  for (const x of v)
    if (!['string', 'number', 'boolean'].includes(typeof x))
      throw new SearchError('invalid_request', `filter ${field}: values must be strings, numbers or booleans`);
  return (v as Scalar[]).map(String);
};

/**
 * Validates `filters` against the schema and turns them into a list of conditions. A condition on a field that isn't
 * declared for it throws (a typo would otherwise silently match everything). Empty value lists mean "no constraint".
 */
export function normalizeFilters(
  schema: ResolvedSchema,
  filters: Record<string, FilterCondition | null | undefined> | undefined,
): NormalizedFilter[] {
  const out: NormalizedFilter[] = [];
  for (const [field, cond] of Object.entries(filters ?? {})) {
    if (cond === undefined || cond === null) continue;
    if (isRange(cond)) {
      if (!schema.sortable.has(field))
        throw new SearchError('not_sortable', `field ${field} is not sortable (range filters need a sortable field)`);
      const r: RangeFilter = { field, op: 'range' };
      for (const k of RANGE_KEYS) {
        const v = cond[k];
        if (v === undefined) continue;
        if (typeof v !== 'number' && typeof v !== 'string')
          throw new SearchError('invalid_request', `filter ${field}.${k} must be a number or string`);
        if (typeof v === 'number' && !Number.isFinite(v))
          throw new SearchError('invalid_request', `filter ${field}.${k} must be finite`);
        r[k] = v;
      }
      out.push(r);
      continue;
    }
    if (!schema.filterable.has(field)) {
      // A plain equality on a sortable-only field is a degenerate range.
      if (schema.sortable.has(field) && (typeof cond === 'number' || typeof cond === 'string')) {
        out.push({ field, op: 'range', gte: cond, lte: cond });
        continue;
      }
      throw new SearchError('not_filterable', `field ${field} is not filterable`);
    }
    let f: KeywordFilter;
    if (Array.isArray(cond)) f = { field, op: 'all', values: scalars(field, cond) };
    else if (typeof cond === 'object') {
      const keys = Object.keys(cond);
      const op = keys[0];
      if (keys.length !== 1 || (op !== 'any' && op !== 'all' && op !== 'not'))
        throw new SearchError('invalid_request', `filter ${field}: use one of any / all / not / gt / gte / lt / lte`);
      f = { field, op, values: scalars(field, (cond as Record<string, unknown>)[op]) };
    } else f = { field, op: 'all', values: scalars(field, [cond]) };
    f.values = [...new Set(f.values)];
    if (f.values.length) out.push(f);
  }
  return out;
}

/** Orders two sort / range values: numbers numerically, otherwise by code unit; mixed types: numbers first. */
export function compareValues(a: unknown, b: unknown): number {
  const an = a === undefined || a === null;
  const bn = b === undefined || b === null;
  if (an || bn) return an && bn ? 0 : an ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** A sortable field's value as stored for sorting / ranges: numbers and strings kept, booleans as 0/1, else null. */
export function sortValue(v: unknown): number | string | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Array.isArray(v)) return v.length ? sortValue(v[0]) : null;
  return null;
}

function inRange(v: unknown, r: RangeCondition): boolean {
  const x = sortValue(v);
  if (x === null) return false;
  const cmp = (bound: number | string) =>
    typeof x === 'number' && typeof bound === 'number' ? x - bound : compareValues(String(x), String(bound));
  if (r.gt !== undefined && !(cmp(r.gt) > 0)) return false;
  if (r.gte !== undefined && !(cmp(r.gte) >= 0)) return false;
  if (r.lt !== undefined && !(cmp(r.lt) < 0)) return false;
  if (r.lte !== undefined && !(cmp(r.lte) <= 0)) return false;
  return true;
}

/** Evaluates normalized filters on a document (memory backend; tests). */
export function matchesFilters(d: Doc, filters: readonly NormalizedFilter[]): boolean {
  for (const f of filters) {
    if (f.op === 'range') {
      if (!inRange(d[f.field], f)) return false;
      continue;
    }
    const have = valuesOf(d[f.field]);
    if (f.op === 'all' && !f.values.every((v) => have.includes(v))) return false;
    if (f.op === 'any' && !f.values.some((v) => have.includes(v))) return false;
    if (f.op === 'not' && f.values.some((v) => have.includes(v))) return false;
  }
  return true;
}
