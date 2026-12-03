/**
 * Opaque, URL-safe pagination cursors. A cursor records where the previous page ended (its last sort key) plus a hash
 * of the query it belongs to, so it keeps working while documents are added or removed and is rejected when reused
 * with a different query.
 *
 * @module
 */
import { SearchError } from './errors.js';
import { hash53 } from './hash.js';
import type { SearchRequest } from './types.js';

const PREFIX = 'c1.';

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Serializes a cursor payload (any JSON value) bound to a query key. */
export function encodeCursor(queryKey: string, after: unknown): string {
  return PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify({ k: queryKey, a: after })));
}

/** Decodes a cursor made by {@link encodeCursor} for the same query key. Throws `SearchError('invalid_cursor')`. */
export function decodeCursor<T = unknown>(queryKey: string, cursor: string): T {
  let parsed: { k?: unknown; a?: unknown };
  try {
    if (!cursor.startsWith(PREFIX)) throw new Error('prefix');
    parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(cursor.slice(PREFIX.length)))) as typeof parsed;
  } catch {
    throw new SearchError('invalid_cursor', 'malformed cursor');
  }
  if (parsed.k !== queryKey) throw new SearchError('invalid_cursor', 'cursor belongs to a different query');
  return parsed.a as T;
}

/** A stable key for everything that determines result order: q, filters, sort, fuzzy, prefix. */
export function queryKey(req: SearchRequest): string {
  return hash53(
    JSON.stringify([
      req.q ?? '',
      req.filters ?? null,
      req.sort ?? null,
      req.fuzzy !== false,
      req.prefix !== false,
      req.boost ?? null,
      req.near ?? null,
      // appended only when set, so cursors of requests without it keep their keys
      ...(req.collapse ? [req.collapse] : []),
    ]),
  ).toString(36);
}
