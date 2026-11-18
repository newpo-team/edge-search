/**
 * Facet count helpers.
 *
 * @module
 */

/** The `limit` most frequent values, count desc then value asc, as a plain object (insertion order = rank). */
export function topValues(counts: Iterable<[string, number]>, limit: number): Record<string, number> {
  const arr = [...counts].filter(([, c]) => c > 0);
  arr.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return Object.fromEntries(arr.slice(0, Math.max(0, limit)));
}

/** Sums facet counts from several partial results (shards) and keeps the top `limit` values per field. */
export function mergeFacets(
  parts: readonly Record<string, Record<string, number>>[],
  limit: number,
): Record<string, Record<string, number>> {
  const acc = new Map<string, Map<string, number>>();
  for (const p of parts)
    for (const [field, vals] of Object.entries(p)) {
      let m = acc.get(field);
      if (!m) acc.set(field, (m = new Map()));
      for (const [v, c] of Object.entries(vals)) m.set(v, (m.get(v) ?? 0) + c);
    }
  const out: Record<string, Record<string, number>> = {};
  for (const [field, m] of acc) out[field] = topValues(m, limit);
  return out;
}

/** Scales sampled counts up to an estimated total (approximate facets on very broad queries). */
export function scaleFacets(
  facets: Record<string, Record<string, number>>,
  factor: number,
): Record<string, Record<string, number>> {
  if (factor === 1) return facets;
  const out: Record<string, Record<string, number>> = {};
  for (const [f, vals] of Object.entries(facets))
    out[f] = Object.fromEntries(Object.entries(vals).map(([v, c]) => [v, Math.max(1, Math.round(c * factor))]));
  return out;
}
